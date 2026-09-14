import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import { clerkMiddleware, getAuth } from "@clerk/express";
import type { Request, Response } from "express";
import { desc, eq } from "drizzle-orm";
import { db, memoriesTable, messagesTable, voiceProfilesTable } from "@workspace/db";
import { buildSystemInstruction, identifyOrEnrollSpeaker } from "@workspace/gemini";
import {
  GrokRealtimeSession,
  eventText,
  type RealtimeEvent,
} from "@workspace/grok-voice";
import { getOrCreateProfile } from "../../lib/getOrCreateProfile";
import {
  listMemoryFacts,
  persistRealtimeVoiceTurn,
  saveMemoryFact,
} from "../../lib/companionExchange";
import { findOwnedConversation } from "./shared";
import { logger } from "../../lib/logger";

/**
 * Speech-to-speech voice pipeline over a persistent WebSocket.
 *
 * Browser  --PCM16 16kHz-->  this server  --binary PCM-->  xAI Realtime
 *         <--PCM16 16kHz--               <--binary/JSON--  (hosted Voice Agent)
 *
 * Transcripts are persisted to `messages` and durable facts to `memories`
 * the same tables the text chat and phone MCP bridge use. The xAI API key
 * never leaves this process.
 *
 * Turn-taking is xAI server VAD. Wake-word mode (profile.wakeWordEnabled)
 * just lengthens silence_duration_ms so mid-thought pauses don't cut the
 * turn — the spoken keyword itself is no longer required on this path.
 */

const WS_PATH = "/ws/voice-stream";
const HISTORY_LIMIT = 20;
const wss = new WebSocketServer({ noServer: true });

interface ConnCtx { userId: string; conversationId: number }

const MEMORY_TOOLS: Record<string, unknown>[] = [
  {
    type: "function",
    name: "save_memory",
    description:
      "Save a durable fact about the person you are speaking with: their name, important people in their life, ongoing situations, preferences, or goals. Call this when they share something worth remembering long-term. Do not save greetings or one-off feelings.",
    parameters: {
      type: "object",
      properties: {
        fact: { type: "string", description: "A short standalone fact." },
      },
      required: ["fact"],
    },
  },
  {
    type: "function",
    name: "get_memories",
    description:
      "Fetch remembered facts about this person from past companion conversations.",
    parameters: { type: "object", properties: {} },
  },
];

export function handleVoiceStreamUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
  const url = new URL(req.url ?? "", "http://internal");
  if (url.pathname !== WS_PATH) return;

  const conversationIdRaw = url.searchParams.get("conversationId");
  const conversationId = conversationIdRaw ? Number(conversationIdRaw) : NaN;
  if (!conversationIdRaw || Number.isNaN(conversationId)) {
    socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
    socket.destroy();
    return;
  }

  const token = url.searchParams.get("token");
  if (token) { req.headers.authorization = `Bearer ${token}`; }

  const stubRes = {
    setHeader() { return stubRes; },
    getHeader() { return undefined; },
    writeHead() { return stubRes; },
    end() {},
  } as unknown as Response;

  clerkMiddleware()(req as unknown as Request, stubRes, () => {
    const auth = getAuth(req as unknown as Request);
    const userId = auth?.userId;
    if (!userId) { socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n"); socket.destroy(); return; }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req, { userId, conversationId } satisfies ConnCtx);
    });
  });
}

wss.on("connection", (ws: WebSocket, _req: IncomingMessage, ctx: ConnCtx) => {
  void runVoiceStreamConnection(ws, ctx).catch((err) => {
    logger.error({ err }, "voice-stream connection failed");
    try { ws.send(JSON.stringify({ type: "error", message: "Internal error" })); } catch { /* socket closed */ }
    ws.close();
  });
});

function sendJson(ws: WebSocket, payload: unknown): void {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(payload));
}

function sendPcm(ws: WebSocket, pcm: Buffer): void {
  if (ws.readyState === ws.OPEN) ws.send(pcm);
}

function buildRealtimeInstructions(params: {
  companionName: string;
  preferredName: string | null;
  memories: string[];
  history: { role: "user" | "assistant"; content: string }[];
}): string {
  const persona = buildSystemInstruction({
    companionName: params.companionName,
    preferredName: params.preferredName,
    memories: params.memories,
  });

  const historyBlock = params.history.length
    ? `Recent conversation for continuity (do not re-greet as if you just met):\n${params.history
        .map((t) => `${t.role === "user" ? "Them" : "You"}: ${t.content}`)
        .join("\n")}`
    : "This conversation is just beginning. Wait for them to speak first.";

  return `${persona}

This is a live spoken web session. The person is already signed in to their account. Never ask for a phone access code, PIN, or call verify_caller. Do not mention tools, databases, or that you are saving things unless they ask.

You have save_memory and get_memories tools for durable facts. Use save_memory when they share something worth remembering long-term.

${historyBlock}`;
}

async function runVoiceStreamConnection(ws: WebSocket, ctx: ConnCtx): Promise<void> {
  const { userId, conversationId } = ctx;

  const conversation = await findOwnedConversation(conversationId, userId);
  if (!conversation) {
    sendJson(ws, { type: "error", message: "Conversation not found" });
    ws.close();
    return;
  }

  const profile = await getOrCreateProfile(userId);
  const wakeWordEnabled = profile.wakeWordEnabled ?? false;

  const [existingMemories, priorMessages] = await Promise.all([
    db.select().from(memoriesTable).where(eq(memoriesTable.userId, userId)),
    db
      .select()
      .from(messagesTable)
      .where(eq(messagesTable.conversationId, conversationId))
      .orderBy(desc(messagesTable.createdAt))
      .limit(HISTORY_LIMIT),
  ]);

  const history = priorMessages
    .reverse()
    .map((m) => ({ role: m.role, content: m.content }));

  let userTranscript = "";
  let assistantTranscript = "";
  let speakerName: string | null = null;
  let utteranceChunks: Buffer[] = [];
  let identifying = false;
  const pendingFnCalls = new Set<string>();
  let closed = false;

  const realtime = new GrokRealtimeSession({
    instructions: buildRealtimeInstructions({
      companionName: profile.companionName,
      preferredName: profile.preferredName,
      memories: existingMemories.map((m) => m.content),
      history,
    }),
    silenceDurationMs: wakeWordEnabled ? 2200 : 800,
    tools: MEMORY_TOOLS,
    onAudio: (pcm) => sendPcm(ws, pcm),
    onError: (err) => {
      logger.warn({ err }, "xAI realtime error");
      sendJson(ws, { type: "error", message: err.message || "Voice agent error" });
    },
    onClose: () => {
      if (!closed && ws.readyState === ws.OPEN) {
        sendJson(ws, { type: "error", message: "Voice agent disconnected" });
        ws.close();
      }
    },
    onEvent: (event) => {
      void handleRealtimeEvent(event);
    },
  });

  async function persistCurrentTurn(): Promise<void> {
    const userContent = userTranscript;
    const assistantContent = assistantTranscript;
    userTranscript = "";
    assistantTranscript = "";
    try {
      await persistRealtimeVoiceTurn({
        conversationId,
        userId,
        userContent,
        assistantContent,
        speakerName,
      });
    } catch (err) {
      logger.warn({ err }, "Failed to persist realtime voice turn");
    }
  }

  async function identifySpeaker(audioBuffer: Buffer, transcript: string): Promise<void> {
    if (identifying || audioBuffer.length < 16000) return;
    identifying = true;
    try {
      const enrolledProfiles = await db
        .select({
          id: voiceProfilesTable.id,
          name: voiceProfilesTable.name,
          sampleAudio: voiceProfilesTable.sampleAudio,
          sampleMimeType: voiceProfilesTable.sampleMimeType,
        })
        .from(voiceProfilesTable)
        .where(eq(voiceProfilesTable.userId, userId));

      const result = await identifyOrEnrollSpeaker({
        profiles: enrolledProfiles,
        newAudioBase64: audioBuffer.toString("base64"),
        newMimeType: "audio/pcm",
        transcript,
      });

      if (result.matchedProfileId !== null) {
        speakerName = result.matchedName;
        db.update(voiceProfilesTable)
          .set({ lastHeardAt: new Date() })
          .where(eq(voiceProfilesTable.id, result.matchedProfileId))
          .execute()
          .catch(() => { /* non-critical */ });
      } else if (result.introducedName) {
        speakerName = result.introducedName;
      }
    } catch (err) {
      logger.warn({ err }, "Speaker identification failed, continuing without it");
    } finally {
      identifying = false;
    }
  }

  async function handleFunctionCall(event: RealtimeEvent): Promise<void> {
    const name = eventText(event, "name");
    const callId = eventText(event, "call_id");
    if (!callId) return;
    pendingFnCalls.add(callId);

    let output = "Unable to complete that.";
    try {
      const rawArgs = eventText(event, "arguments") || "{}";
      const args = JSON.parse(rawArgs) as Record<string, unknown>;
      if (name === "save_memory") {
        const fact = typeof args.fact === "string" ? args.fact : "";
        await saveMemoryFact(userId, fact);
        output = fact.trim() ? "Saved." : "No fact provided, nothing saved.";
      } else if (name === "get_memories") {
        const facts = await listMemoryFacts(userId);
        output = facts.length === 0 ? "No remembered facts yet." : facts.map((f) => `- ${f}`).join("\n");
      } else {
        output = `Unknown function: ${name}`;
      }
    } catch (err) {
      logger.warn({ err, name }, "Realtime function call failed");
      output = "That didn't work — continue without it.";
    }

    realtime.sendEvent({
      type: "conversation.item.create",
      item: { type: "function_call_output", call_id: callId, output },
    });
    pendingFnCalls.delete(callId);
    if (pendingFnCalls.size === 0) realtime.createResponse();
  }

  function handleRealtimeEvent(event: RealtimeEvent): void {
    const type = event.type;

    if (type === "input_audio_buffer.speech_started") {
      sendJson(ws, { type: "speech-started" });
      assistantTranscript = assistantTranscript.trim();
      return;
    }

    if (
      type === "conversation.item.input_audio_transcription.delta" ||
      type === "input_audio_transcription.delta"
    ) {
      const delta = eventText(event, "delta", "transcript", "text");
      if (delta) sendJson(ws, { type: "transcript", text: delta, isFinal: false });
      return;
    }

    if (
      type === "conversation.item.input_audio_transcription.completed" ||
      type === "conversation.item.input_audio_transcription.done" ||
      type === "conversation.item.input_audio_transcription.failed"
    ) {
      const text = eventText(event, "transcript", "text");
      if (text) {
        userTranscript = userTranscript ? `${userTranscript} ${text}`.trim() : text;
        sendJson(ws, { type: "transcript", text, isFinal: true });
        const audioBuffer = Buffer.concat(utteranceChunks);
        utteranceChunks = [];
        void identifySpeaker(audioBuffer, text);
      }
      return;
    }

    if (type === "response.output_audio_transcript.delta" || type === "response.audio_transcript.delta") {
      const delta = eventText(event, "delta", "transcript", "text");
      if (delta) {
        assistantTranscript += delta;
        sendJson(ws, { type: "assistant-sentence", text: delta });
      }
      return;
    }

    if (type === "response.output_audio_transcript.done" || type === "response.audio_transcript.done") {
      const text = eventText(event, "transcript", "text");
      if (text && !assistantTranscript) assistantTranscript = text;
      return;
    }

    if (type === "response.function_call_arguments.done") {
      void handleFunctionCall(event);
      return;
    }

    if (type === "response.done") {
      if (pendingFnCalls.size > 0) return;
      sendJson(ws, { type: "assistant-done" });
      void persistCurrentTurn();
    }
  }

  const earlyAudio: Buffer[] = [];
  let forwarding = false;

  ws.on("message", (data: WebSocket.RawData, isBinary: boolean) => {
    if (isBinary) {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      utteranceChunks.push(buf);
      if (forwarding) realtime.sendAudio(buf);
      else earlyAudio.push(buf);
      return;
    }
    try {
      const msg = JSON.parse(data.toString()) as { type?: string };
      if (msg.type === "barge-in") {
        realtime.cancelResponse();
      }
    } catch { /* ignore malformed control frames */ }
  });

  ws.on("close", () => {
    closed = true;
    realtime.close();
  });

  try {
    await realtime.ready;
  } catch (err) {
    logger.error({ err }, "Failed to open xAI realtime socket");
    sendJson(ws, { type: "error", message: "Could not reach the voice agent" });
    ws.close();
    return;
  }

  if (ws.readyState !== ws.OPEN) {
    realtime.close();
    return;
  }

  for (const buf of earlyAudio) realtime.sendAudio(buf);
  earlyAudio.length = 0;
  forwarding = true;
  sendJson(ws, { type: "session-ready", sampleRate: 16000, encoding: "pcm16le" });
}

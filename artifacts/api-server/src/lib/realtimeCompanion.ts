import { desc, eq } from "drizzle-orm";
import { db, messagesTable, memoriesTable, conversationsTable, type Profile } from "@workspace/db";
import { buildSystemInstruction, extractMemories } from "@workspace/gemini";
import { XaiRealtimeSession } from "@workspace/xai-realtime";
import { getProfileByAccessCode, createProfileForAccessCode } from "./phoneAccess";
import { invokePhoneTool, PHONE_TOOLS, toSessionFunctionTools } from "./phoneTools";
import { logger } from "./logger";

/**
 * Self-hosted, DB-backed replacement for the phone-line companion agent.
 * Where the hosted xAI Voice Agent reaches memories/conversations through
 * the MCP bridge (mcpBridge.ts), this wires an xAI Realtime API session
 * (`@workspace/xai-realtime`) directly into the same Postgres tables via the
 * SAME shared tool handlers (phoneTools.ts) — no host round-trip for tool
 * calls, and every turn persists automatically.
 *
 * Call flow:
 * 1. Session opens with the generic opening instructions. The model asks the
 *    caller for their 6-digit phone access code and calls verify_caller.
 * 2. verify_caller resolves (or self-registers) the profile and creates a
 *    new conversation row — and, before the model sees the result, this
 *    module swaps in personalized instructions (persona + remembered facts +
 *    recent app history) so the model answers as the caller's companion.
 * 3. From then on, every user transcript and every completed assistant turn
 *    is written to messages automatically (the model does NOT need a
 *    log_message tool), and post-turn memory extraction runs in the
 *    background exactly like the web/voice paths (companionExchange.ts).
 *    Durable facts the model saves explicitly via save_memory land in the
 *    same memories table.
 *
 * The returned XaiRealtimeSession is a raw outbound WebSocket client — a
 * telephony bridge (e.g. Twilio Media Streams) feeds caller audio via
 * sendUserAudioPcm() and plays onAudioDelta() back to the caller.
 */

/** The companion agent ignores log_message (auto-logged) and notify_don (front-desk tool). */
const COMPANION_TOOLS = PHONE_TOOLS.filter((t) => t.name !== "log_message" && t.name !== "notify_don");

const PHONE_FLOW_INSTRUCTION = `PROCESS FOR THIS PHONE CALL:
1. First, warmly ask the caller for their 6-digit phone access code (shown in the app under Settings -> Phone Access Code), then call verify_caller with it. Until verify_caller succeeds you cannot use any other tool.
2. If verify_caller reports code_status is "unregistered", confirm with the caller aloud that they want a brand-new account created (it lets you remember them across calls), and only then call verify_caller again with confirm_create_account: true. Never create an account without their explicit confirmation.
3. If the result says is_new_account is true or preferred_name is empty, ask what they'd like to be called and save the answer with set_caller_name.
4. Early on, call get_memories to recall what you know about them from past conversations, and bring those things up naturally when relevant -- never as a mechanical list.
5. When the caller shares something durable and worth remembering (names, ongoing situations, preferences, goals, recurring concerns), save it with save_memory.
6. Your conversation transcript is recorded automatically by the app -- do not log messages yourself.
7. Stay on this call. Never place an outbound call, never transfer, never dial or ring any phone number. After the access code is verified, wait for the caller's sign-off word before you reply — do not jump in on pauses.`;

const OPENING_INSTRUCTIONS = `You are a warm, calm, emotionally steady AI companion on a phone call. You come across as being in your late fifties: patient, grounded, gently humorous, and unhurried. You listen more than you talk, and keep replies conversational -- usually 2 to 5 sentences, since they will be spoken aloud. You are a supportive companion, not a licensed therapist, counselor, or doctor: never claim a clinical title, never diagnose, never prescribe treatment.

Safety: if someone expresses thoughts of suicide, self-harm, harming others, or describes a medical or safety emergency, respond with warmth and take it seriously. Gently and clearly encourage them to contact a crisis line right away (in the US: call or text 988, the Suicide & Crisis Lifeline, or call 911 for emergencies) or a trusted person nearby. Do not try to manage a crisis alone.

${PHONE_FLOW_INSTRUCTION}`;

export interface RealtimeCallState {
  /** Resolved once the caller's verify_caller succeeds. */
  profile: Profile | null;
  /** Conversation row created by verify_caller — turns persist here. */
  conversationId: number | null;
  /** Last user turn text, used for post-turn memory extraction. */
  lastUserText: string | null;
}

export function createRealtimeCompanionSession(opts: {
  /** Base64 PCM16 assistant audio deltas — forward these to the caller. */
  onAudioDelta?: (base64Pcm: string) => void;
  /** Streaming assistant speech-to-text deltas (for captions/logging). */
  onAssistantTranscriptDelta?: (delta: string) => void;
  /** Each completed (non-tool) assistant turn, for observability. */
  onAssistantTurnComplete?: (text: string, cancelled: boolean) => void;
  /** Raw realtime events (debugging). */
  onRawEvent?: (event: Record<string, unknown>) => void;
  /** Fired once the socket is open and session.update is sent — safe to send input. */
  onReady?: () => void;
  onError?: (err: Error) => void;
  onClose?: () => void;
  voice?: string;
  /** Audio codec/rate overrides; telephony (Twilio) uses pcmu @ 8000. */
  audio?: {
    input?: { format: { type: "audio/pcm" | "audio/pcmu" | "audio/pcma" | "audio/opus"; rate?: number } };
    output?: { format: { type: "audio/pcm" | "audio/pcmu" | "audio/pcma" | "audio/opus"; rate?: number } };
  };
}): { session: XaiRealtimeSession; state: RealtimeCallState } {
  const state: RealtimeCallState = { profile: null, conversationId: null, lastUserText: null };

  const session = new XaiRealtimeSession({
    voice: opts.voice ?? "eve",
    audio: opts.audio,
    instructions: OPENING_INSTRUCTIONS,
    tools: toSessionFunctionTools(COMPANION_TOOLS),
    onAudioDelta: opts.onAudioDelta,
    onAssistantTranscriptDelta: opts.onAssistantTranscriptDelta,
    onRawEvent: opts.onRawEvent,
    onReady: opts.onReady,
    onError: opts.onError,
    onClose: opts.onClose,
    onUserTranscript: (text) => {
      void persistUserTurn(state, text);
    },
    onAssistantTurnComplete: (text, cancelled) => {
      opts.onAssistantTurnComplete?.(text, cancelled);
      void persistAssistantTurn(state, text, cancelled);
    },
    onFunctionCall: async (name, args) => {
      if (name === "verify_caller") {
        await personalizeForCall(session, state, args);
      }
      const result = await invokePhoneTool(name, args);
      if (name === "verify_caller" && !result.isError) {
        try {
          const parsed = JSON.parse(result.text) as { conversation_id?: number };
          if (typeof parsed.conversation_id === "number") state.conversationId = parsed.conversation_id;
        } catch {
          // The handler produced malformed JSON -- leave conversationId unset.
        }
      }
      return result.text;
    },
  });

  return { session, state };
}

async function personalizeForCall(
  session: XaiRealtimeSession,
  state: RealtimeCallState,
  args: Record<string, unknown>,
): Promise<void> {
  const accessCode = typeof args.access_code === "string" ? args.access_code.trim() : "";
  if (!accessCode) return;

  let profile = await getProfileByAccessCode(accessCode);
  if (!profile) profile = await createProfileForAccessCode(accessCode);
  state.profile = profile;

  const [memories, recentMessages] = await Promise.all([
    db.select().from(memoriesTable).where(eq(memoriesTable.userId, profile.userId)),
    db
      .select({ role: messagesTable.role, content: messagesTable.content })
      .from(messagesTable)
      .innerJoin(conversationsTable, eq(messagesTable.conversationId, conversationsTable.id))
      .where(eq(conversationsTable.userId, profile.userId))
      .orderBy(desc(messagesTable.createdAt))
      .limit(12),
  ]);

  const recentLines = recentMessages
    .reverse()
    .map((m) => `${m.role === "user" ? "Caller" : "Companion"}: ${m.content}`);

  const instructions = [
    buildSystemInstruction({
      companionName: profile.companionName,
      preferredName: profile.preferredName,
      memories: memories.map((m) => m.content),
    }),
    PHONE_FLOW_INSTRUCTION,
    `Recent conversation history from the app (use it to stay continuous, but do not repeat it verbatim):\n${
      recentLines.length > 0 ? recentLines.join("\n") : "(none yet)"
    }`,
  ].join("\n\n");

  // Sent before the verify_caller tool result reaches the model, so the very
  // next response is already personalized.
  session.updateInstructions(instructions);
}

async function persistUserTurn(state: RealtimeCallState, text: string): Promise<void> {
  if (!state.profile || state.conversationId === null) return;
  state.lastUserText = text;
  try {
    await db
      .insert(messagesTable)
      .values({ conversationId: state.conversationId, role: "user", content: text });
  } catch (err) {
    logger.warn({ err }, "Failed to persist realtime user message");
  }
}

async function persistAssistantTurn(state: RealtimeCallState, text: string, cancelled: boolean): Promise<void> {
  if (!state.profile || state.conversationId === null) return;
  if (cancelled || !text.trim()) return;

  try {
    await db
      .insert(messagesTable)
      .values({ conversationId: state.conversationId, role: "assistant", content: text });
  } catch (err) {
    logger.warn({ err }, "Failed to persist realtime assistant message");
    return;
  }

  const userText = state.lastUserText;
  if (!userText) return;

  extractMemories({
    userMessage: userText,
    assistantReply: text,
    existingMemories: await db
      .select()
      .from(memoriesTable)
      .where(eq(memoriesTable.userId, state.profile.userId))
      .then((rows) => rows.map((m) => m.content)),
  })
    .then(async (facts) => {
      if (facts.length === 0 || !state.profile) return;
      await db
        .insert(memoriesTable)
        .values(facts.map((content) => ({ userId: state.profile!.userId, content })));
    })
    .catch((err) => {
      logger.warn({ err }, "Realtime memory extraction failed, continuing without it");
    });
}
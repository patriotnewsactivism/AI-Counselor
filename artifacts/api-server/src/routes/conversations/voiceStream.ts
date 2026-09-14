import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import { clerkMiddleware, getAuth } from "@clerk/express";
import type { Request, Response } from "express";
import { getOrCreateProfile } from "../../lib/getOrCreateProfile";
import { createKeywordVoiceSession } from "../../lib/keywordVoice";
import { findOwnedConversation } from "./shared";
import { logger } from "../../lib/logger";

/**
 * Browser live voice: Grok STT listens continuously, the companion only
 * replies after the sign-off keyword (default "over"). No server-VAD, no
 * hosted Voice Agent, no 6-digit phone code — the user is already signed
 * in with Clerk. Turns persist through runCompanionExchangePipelined
 * (messages + background memory extraction).
 */

const WS_PATH = "/ws/voice-stream";
const wss = new WebSocketServer({ noServer: true });

interface ConnCtx { userId: string; conversationId: number }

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

async function runVoiceStreamConnection(ws: WebSocket, ctx: ConnCtx): Promise<void> {
  const { userId, conversationId } = ctx;

  const conversation = await findOwnedConversation(conversationId, userId);
  if (!conversation) {
    ws.send(JSON.stringify({ type: "error", message: "Conversation not found" }));
    ws.close();
    return;
  }

  const profile = await getOrCreateProfile(userId);
  const keyword = (profile.wakeWord?.trim() || "over").trim().toLowerCase();

  const session = createKeywordVoiceSession({
    conversationId,
    userId,
    profile,
    keyword,
    tts: "mp3",
    handlers: {
      onTranscript: (text, isFinal) => {
        if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: "transcript", text, isFinal }));
      },
      onAssistantSentence: (text) => {
        if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: "assistant-sentence", text }));
      },
      onAssistantAudio: (audio) => {
        if (ws.readyState === ws.OPEN) ws.send(audio);
      },
      onAssistantDone: () => {
        if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: "assistant-done" }));
      },
      onError: (message) => {
        if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: "error", message }));
      },
    },
  });

  ws.on("message", (data: WebSocket.RawData, isBinary: boolean) => {
    if (isBinary) {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      session.sendPcm16k(buf);
      return;
    }
    try {
      const msg = JSON.parse(data.toString()) as { type?: string };
      // Client may still send barge-in; we do not auto-barge. Keyword during
      // her reply is what cuts her off (handled inside the STT loop).
      if (msg.type === "barge-in") session.cancelSpeaking();
    } catch { /* ignore malformed control frames */ }
  });

  ws.on("close", () => session.close());
}

import { Router, type IRouter } from "express";
import type { Request, Response } from "express";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import { GrokTranscriptionStream, synthesizeSpeechGrok } from "@workspace/grok-voice";
import { createKeywordVoiceSession, extractAccessCode, type KeywordVoiceSession } from "../lib/keywordVoice";
import { invokePhoneTool } from "../lib/phoneTools";
import { getProfileByAccessCode } from "../lib/phoneAccess";
import { mulaw8kToPcm16k, pcm16ToMulaw } from "../lib/g711";
import { splitOnTriggerWord } from "../lib/keywordVoice";
import { disableForwardingForNumber, normalizeE164 } from "@workspace/telnyx";
import { logger } from "../lib/logger";

/**
 * Production phone line: Twilio or Telnyx media streams → keyword-gated
 * companion (Grok STT + LLM + Grok TTS) → Postgres.
 *
 * This is NOT the hosted xAI Voice Agent. Live S2S agents barge in on
 * pauses; Anna waits for the sign-off word. After the 6-digit access code
 * identifies the account we stay on THIS call — we never Dial, transfer, or
 * ring another number.
 *
 * Point Telnyx numbers at POST /api/phone/texml (Twilio: /api/phone/twiml).
 * Routing: TELNYX_ANNA_NUMBER → companion; TELNYX_DESK_NUMBER → front desk.
 * Neither path Dials or forwards — we stay on the inbound call.
 */

const WS_PATH = "/realtime/phone";
const STREAM_SECRET =
  process.env.PHONE_STREAM_SECRET ||
  process.env.SESSION_SECRET ||
  "anna-phone-stream";
const PHONE_VOICE = process.env.PHONE_VOICE ?? "eve";

const wss = new WebSocketServer({ noServer: true });

export function handlePhoneStreamUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
  const url = new URL(req.url ?? "", "http://internal");
  if (url.pathname !== WS_PATH) return;

  const token = url.searchParams.get("token") ?? "";
  const authorized = token === STREAM_SECRET;

  if (!authorized) {
    socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
    socket.destroy();
    return;
  }

  const line = url.searchParams.get("line") === "desk" ? "desk" : "anna";
  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit("connection", ws, req, { callSid: url.searchParams.get("callSid") ?? undefined, line });
  });
}

wss.on("connection", (ws: WebSocket, _req: IncomingMessage, ctx?: { callSid?: string; line?: "anna" | "desk" }) => {
  const callSid = ctx?.callSid;
  const line = ctx?.line === "desk" ? "desk" : "anna";
  const run = line === "desk" ? runDeskStreamConnection(ws, callSid) : runPhoneStreamConnection(ws, callSid);
  void run.catch((err) => {
    logger.error({ err, callSid, line }, "phone-stream connection failed");
    try { ws.close(); } catch { /* already closed */ }
  });
});

type MediaEvent =
  | { event: "connected" }
  | { event: "start"; stream_id?: string; start?: Record<string, unknown> }
  | { event: "media"; media?: { payload?: string } }
  | { event: "stop"; streamSid?: string; stream_id?: string }
  | { event: "error"; error?: string };

function isAffirmative(text: string): boolean {
  return /\b(yes|yeah|yep|yup|correct|create|please|ok|okay|sure|do it|go ahead)\b/i.test(text);
}

async function ttsMulaw(text: string): Promise<Buffer> {
  const { audio } = await synthesizeSpeechGrok(text, PHONE_VOICE, "pcm8k");
  return pcm16ToMulaw(audio);
}

/**
 * Front-desk line: no access code, no verify_caller (that's what triggered
 * the outbound ring on the hosted agent), no Dial. Listen until the
 * sign-off word, email Don, stay on this call.
 */
async function runDeskStreamConnection(ws: WebSocket, callSid?: string): Promise<void> {
  logger.info({ callSid }, "desk-stream connected");
  const keyword = (process.env.DESK_KEYWORD ?? "over").toLowerCase();
  let streamSid = "";
  let pending = "";
  let closed = false;
  let takingMessage = true;

  const sendMulaw = (mulaw: Buffer) => {
    if (ws.readyState !== ws.OPEN || !streamSid) return;
    ws.send(JSON.stringify({
      event: "media",
      streamSid,
      media: { payload: mulaw.toString("base64") },
    }));
  };
  const speak = async (text: string) => {
    try { sendMulaw(await ttsMulaw(text)); } catch (err) {
      logger.warn({ err, callSid }, "desk TTS failed");
    }
  };

  const stt = new GrokTranscriptionStream({
    sampleRate: 16000,
    onTranscript: (event) => {
      if (!event.isFinal || !event.text.trim() || closed || !takingMessage) return;
      const combined = pending ? `${pending} ${event.text.trim()}`.trim() : event.text.trim();
      const said = splitOnTriggerWord(combined, keyword);
      if (said === null) {
        pending = combined;
        return;
      }
      pending = "";
      takingMessage = false;
      void (async () => {
        await invokePhoneTool("notify_don", {
          caller_name: "Phone caller",
          reason: said || combined || "(no message)",
          urgency: "routine",
        });
        await speak("I've noted that and I'll make sure it gets to them. You can hang up whenever you're ready.");
      })();
    },
    onError: (err) => logger.warn({ err, callSid }, "desk STT error"),
  });

  ws.on("message", (data: WebSocket.RawData) => {
    let raw: string;
    if (Buffer.isBuffer(data)) raw = data.toString();
    else if (Array.isArray(data)) raw = Buffer.concat(data).toString();
    else raw = Buffer.from(data as ArrayBuffer).toString();
    let msg: MediaEvent;
    try { msg = JSON.parse(raw) as MediaEvent; } catch { return; }
    switch (msg.event) {
      case "start": {
        const start = msg.start ?? {};
        streamSid = String(start.streamSid ?? start.stream_sid ?? msg.stream_id ?? start.call_session_id ?? "");
        void speak(`You've reached the front desk. Leave a message, and say ${keyword} when you're done. I won't call you back on this line.`);
        break;
      }
      case "media": {
        const payload = msg.media?.payload;
        if (!payload) break;
        stt.sendAudio(mulaw8kToPcm16k(Buffer.from(payload, "base64")));
        break;
      }
      case "stop":
        closed = true;
        stt.close();
        ws.close();
        break;
      default:
        break;
    }
  });
  ws.on("close", () => { closed = true; stt.close(); });
}

async function runPhoneStreamConnection(ws: WebSocket, callSid?: string): Promise<void> {
  logger.info({ callSid }, "phone-stream connected");

  let streamSid = "";
  let phase: "code" | "confirm" | "talk" = "code";
  let pendingCode = "";
  let voice: KeywordVoiceSession | null = null;
  let closed = false;
  let verifying = false;

  const sendMulaw = (mulaw: Buffer) => {
    if (ws.readyState !== ws.OPEN || !streamSid) return;
    ws.send(JSON.stringify({
      event: "media",
      streamSid,
      media: { payload: mulaw.toString("base64") },
    }));
  };

  const speak = async (text: string) => {
    try {
      sendMulaw(await ttsMulaw(text));
    } catch (err) {
      logger.warn({ err, callSid }, "phone TTS failed");
    }
  };

  const stt = new GrokTranscriptionStream({
    sampleRate: 16000,
    onTranscript: (event) => {
      if (!event.isFinal || !event.text.trim() || closed) return;
      void onFinalTranscript(event.text.trim());
    },
    onError: (err) => logger.warn({ err, callSid }, "phone STT error"),
  });

  async function beginTalk(accessCode: string, confirmCreate: boolean): Promise<void> {
    if (verifying || phase === "talk") return;
    verifying = true;
    try {
      const result = await invokePhoneTool("verify_caller", {
        access_code: accessCode,
        ...(confirmCreate ? { confirm_create_account: true } : {}),
      });

      if (result.isError) {
        await speak("I couldn't use that code. Could you say the six digits again?");
        phase = "code";
        pendingCode = "";
        return;
      }

      let parsed: { conversation_id?: number; code_status?: string; preferred_name?: string | null; companion_name?: string };
      try {
        parsed = JSON.parse(result.text) as typeof parsed;
      } catch {
        await speak("I had trouble with that. Please say the six digit code again.");
        phase = "code";
        return;
      }

      if (parsed.code_status === "unregistered") {
        pendingCode = accessCode;
        phase = "confirm";
        await speak("I don't have that code on file yet. Would you like me to create a new account so I can remember you across calls? Say yes when you're ready.");
        return;
      }

      const profile = await getProfileByAccessCode(accessCode);
      if (!profile || typeof parsed.conversation_id !== "number") {
        await speak("I couldn't open your account. Please try the six digit code again.");
        phase = "code";
        return;
      }

      const keyword = (profile.wakeWord?.trim() || "over").toLowerCase();
      const session = createKeywordVoiceSession({
        conversationId: parsed.conversation_id,
        userId: profile.userId,
        profile,
        keyword,
        tts: "mulaw8k",
        voice: PHONE_VOICE,
        handlers: {
          onAssistantAudio: (audio) => sendMulaw(audio),
          onError: (message) => logger.warn({ message, callSid }, "keyword voice error"),
        },
      });
      voice = session;
      phase = "talk";
      stt.close();
      // Stay on THIS call. The code was the first turn — Anna answers as
      // the companion (memories included). Later turns wait for the keyword.
      await session.startTurn("Hi, I just called in. I'm here.");
    } catch (err) {
      logger.error({ err, callSid }, "verify_caller path failed — staying on the call");
      voice = null;
      phase = "code";
      await speak("I'm still on the line with you. I had trouble opening your account. Please say the six digit code again.");
    } finally {
      verifying = false;
    }
  }

  async function onFinalTranscript(text: string): Promise<void> {
    if (phase === "talk") return;

    if (phase === "confirm") {
      if (isAffirmative(text) && pendingCode) {
        await beginTalk(pendingCode, true);
        return;
      }
      const retry = extractAccessCode(text);
      if (retry) {
        await beginTalk(retry, false);
        return;
      }
      return;
    }

    const code = extractAccessCode(text);
    if (!code) return;
    await beginTalk(code, false);
  }

  ws.on("message", (data: WebSocket.RawData) => {
    let raw: string;
    if (Buffer.isBuffer(data)) raw = data.toString();
    else if (Array.isArray(data)) raw = Buffer.concat(data).toString();
    else raw = Buffer.from(data as ArrayBuffer).toString();

    let msg: MediaEvent;
    try {
      msg = JSON.parse(raw) as MediaEvent;
    } catch {
      return;
    }

    switch (msg.event) {
      case "connected":
        break;
      case "start": {
        const start = msg.start ?? {};
        streamSid = String(
          start.streamSid ?? start.stream_sid ?? msg.stream_id ?? start.call_session_id ?? "",
        );
        logger.info({ callSid, streamSid }, "phone-stream call started");
        void speak("Hi, you've reached me. To get started, please tell me the six digit access code from your account settings.");
        break;
      }
      case "media": {
        const payload = msg.media?.payload;
        if (!payload) break;
        const mulaw = Buffer.from(payload, "base64");
        const pcm16k = mulaw8kToPcm16k(mulaw);
        if (voice) voice.sendPcm16k(pcm16k);
        else stt.sendAudio(pcm16k);
        break;
      }
      case "stop":
        logger.info({ callSid }, "phone-stream call ended");
        closed = true;
        voice?.close();
        stt.close();
        ws.close();
        break;
      case "error":
        logger.warn({ error: msg.error, callSid }, "phone media stream error");
        break;
      default:
        break;
    }
  });

  ws.on("close", () => {
    closed = true;
    voice?.close();
    stt.close();
  });
}

export const phoneTwimlRouter: IRouter = Router();

phoneTwimlRouter.get("/phone/twiml", handleTwiml);
phoneTwimlRouter.post("/phone/twiml", handleTwiml);
phoneTwimlRouter.get("/phone/texml", handleTexml);
phoneTwimlRouter.post("/phone/texml", handleTexml);

function publicHttpBase(req: Request): string {
  const configured = process.env.PUBLIC_BASE_URL?.replace(/\/$/, "");
  if (configured) return configured;
  const proto = String(req.headers["x-forwarded-proto"] ?? req.protocol ?? "https").split(",")[0]!.trim();
  const host = String(req.headers["x-forwarded-host"] ?? req.headers.host ?? "").split(",")[0]!.trim();
  return host ? `${proto}://${host}` : "";
}

function streamWsUrl(req: Request, line: "anna" | "desk"): string | null {
  const httpBase = publicHttpBase(req);
  if (!httpBase) return null;
  const wsBase = httpBase.replace(/^http/i, "ws");
  return `${wsBase}${WS_PATH}?token=${encodeURIComponent(STREAM_SECRET)}&line=${line}`;
}

function texmlXml(wssUrl: string): string {
  // Telnyx: <Start><Stream> is async — without a following verb the call
  // hangs up immediately (carrier: "cannot be completed"). Pause holds the
  // line open while media streams. bidirectionalMode=rtp lets us speak back.
  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Start>
    <Stream url="${wssUrl}" track="inbound_track" codec="PCMU" bidirectionalMode="rtp" bidirectionalCodec="PCMU" bidirectionalSamplingRate="8000" />
  </Start>
  <Pause length="3600"/>
</Response>`;
}

function sayXml(message: string): string {
  const safe = message.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<Response><Say>${safe}</Say><Hangup/></Response>`;
}

function lineFromRequest(req: Request): "anna" | "desk" {
  const q = req.query.line;
  if (q === "desk" || q === "anna") return q;
  const to = normalizeE164(String(req.body?.To ?? req.body?.to ?? req.query.To ?? req.query.to ?? ""));
  const desk = normalizeE164(process.env.TELNYX_DESK_NUMBER ?? "");
  if (desk && to && to === desk) return "desk";
  return "anna";
}

function handleTwiml(req: Request, res: Response): void {
  handleVoiceXml(req, res, "twiml");
}

function handleTexml(req: Request, res: Response): void {
  handleVoiceXml(req, res, "texml");
}

function handleVoiceXml(req: Request, res: Response, kind: "twiml" | "texml"): void {
  const line = lineFromRequest(req);
  const wssUrl = streamWsUrl(req, line);
  const to = String(req.body?.To ?? req.query.To ?? "");
  logger.info(
    { kind, line, to, hasStream: Boolean(wssUrl) },
    "inbound voice webhook",
  );
  if (to) {
    void disableForwardingForNumber(to).catch((err) => {
      logger.warn({ err, to }, "could not disable Telnyx forwarding on inbound");
    });
  }
  res.status(200).type("text/xml");
  if (!wssUrl) {
    res.send(sayXml("This line is not fully configured yet. Set PUBLIC_BASE_URL on the API server and try again."));
    return;
  }
  if (kind === "twiml") {
    res.send(
      `<?xml version="1.0" encoding="UTF-8"?>\n<Response><Connect><Stream url="${wssUrl}" /></Connect></Response>`,
    );
    return;
  }
  res.send(texmlXml(wssUrl));
}

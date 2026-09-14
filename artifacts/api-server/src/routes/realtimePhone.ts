import { Router, type IRouter } from "express";
import type { Request, Response } from "express";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import net from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
import { createRealtimeCompanionSession } from "../lib/realtimeCompanion";
import { logger } from "../lib/logger";

/**
 * Production phone line: Twilio Media Streams -> xAI Realtime -> Postgres.
 *
 * Point a Twilio phone number (or Studio flow) at GET/POST /api/phone/twiml
 * (returns <Connect><Stream> TwiML). Twilio then opens a WebSocket to
 * /realtime/phone and streams the call audio: G.711 μ-law @ 8 kHz both
 * directions, so the xAI realtime session is configured with audio/pcmu
 * 8000 and media flows through with zero transcoding.
 *
 * Identity/auth: no Clerk session on a phone call. Connections are
 * validated with the ?token= query param equal to PHONE_STREAM_SECRET (set
 * it in your deploy platform; if unset, the endpoint refuses connections in
 * production and allowed only in development -- see below). Once connected,
 * the caller identifies their account with their 6-digit phone access code
 * (verify_caller), exactly like the MCP-bridge path.
 *
 * Per-connection lifecycle (persisted in lib/realtimeCompanion.ts):
 * - session.update with the opening instructions; a short force_message
 *   greeting plays; server-side VAD handles turn-taking from there.
 * - verify_caller (with the confirm_create_account gate) resolves the
 *   account and creates the conversation; instructions are swapped to the
 *   personalized persona + memories + recent history before the model
 *   answers.
 * - Every user transcript and every completed assistant turn is written to
 *   messages; post-turn memory extraction runs in the background.
 */

const WS_PATH = "/realtime/phone";
const STREAM_SECRET = process.env.PHONE_STREAM_SECRET;
const IS_PRODUCTION = process.env.NODE_ENV === "production";

const wss = new WebSocketServer({ noServer: true });

export function handlePhoneStreamUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
  const url = new URL(req.url ?? "", "http://internal");
  if (url.pathname !== WS_PATH) return;

  const token = url.searchParams.get("token") ?? "";
  const authorized =
    STREAM_SECRET !== undefined ? token === STREAM_SECRET : !IS_PRODUCTION;

  if (!authorized) {
    socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
    socket.destroy();
    return;
  }

  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit("connection", ws, req, url.searchParams.get("callSid") ?? undefined);
  });
}

wss.on("connection", (ws: WebSocket, _req: IncomingMessage, callSid?: string) => {
  void runPhoneStreamConnection(ws, callSid).catch((err) => {
    logger.error({ err, callSid }, "phone-stream connection failed");
    try { ws.close(); } catch { /* already closed */ }
  });
});

type TwilioMedia =
  | { event: "connected" }
  | { event: "start"; start: { streamSid: string; callSid: string } }
  | { event: "media"; media: { payload: string } }
  | { event: "stop"; streamSid: string }
  | { event: "error"; error?: string };

async function probeXaiConnectivity(callSid?: string): Promise<void> {
  const probe = net.connect({ host: "api.x.ai", port: 443 });
  probe.setTimeout(5000);
  probe.once("connect", () => {
    logger.info({ callSid }, "raw TCP probe to api.x.ai:443 OK");
    probe.destroy();
  });
  probe.once("timeout", () => {
    logger.warn({ callSid }, "raw TCP probe to api.x.ai:443 TIMEOUT");
    probe.destroy();
  });
  probe.once("error", (err) => {
    logger.warn({ callSid, err: err.message }, "raw TCP probe to api.x.ai:443 FAILED");
  });
}

async function runPhoneStreamConnection(ws: WebSocket, callSid?: string): Promise<void> {
  logger.info({ callSid }, "phone-stream connected");

  let streamSid = "";
  let greeted = false;
  const startedAt = Date.now();

  const { session, state } = createRealtimeCompanionSession({
    voice: process.env.PHONE_VOICE ?? "eve",
    // G.711 μ-law @ 8 kHz — Twilio's native codec, no transcoding needed.
    audio: {
      input: { format: { type: "audio/pcmu", rate: 8000 } },
      output: { format: { type: "audio/pcmu", rate: 8000 } },
    },
    onAudioDelta: (base64Pcmu) => {
      console.log(`[bridge] audio delta ${base64Pcmu.length} chars, twilio ${ws.readyState}`);
      if (ws.readyState !== ws.OPEN) return;
      ws.send(JSON.stringify({ event: "media", streamSid, media: { payload: base64Pcmu } }));
    },
    onRawEvent: (event) => {
      const t = Date.now();
      if (event.type !== "ping") {
        console.log(`[bridge] realtime event type=${event.type ?? "?"} at ${t - startedAt}ms`);
      }
      // Greet only once the server has confirmed session.update — sending
      // the force_message on raw socket open races the session config.
      if (event.type === "session.updated" && !greeted) {
        greeted = true;
        console.log("[bridge] greeting session ready, sending force message");
        session.forceMessage(
          "Hi, you've reached me. To get started, could you tell me the six digit access code from your account settings?",
        );
      }
      if (event.type === "error") logger.warn({ event, callSid }, "realtime error event");
    },
    onError: (err) => logger.warn({ err, callSid }, "realtime session error"),
    onClose: () => logger.info({ callSid }, "phone-stream realtime session closed"),
  });

  ws.on("message", (data: WebSocket.RawData) => {
    let raw: string;
    if (Buffer.isBuffer(data)) raw = data.toString();
    else if (Array.isArray(data)) raw = Buffer.concat(data).toString();
    else raw = Buffer.from(data as ArrayBuffer).toString();

    let msg: TwilioMedia;
    try {
      msg = JSON.parse(raw) as TwilioMedia;
    } catch {
      return; // ignore malformed frames
    }

    switch (msg.event) {
      case "connected":
        break;
      case "start": {
        const start = msg.start;
        streamSid = start.streamSid;
        logger.info({ callSid: start.callSid, streamSid }, "phone-stream call started");
        probeXaiConnectivity(callSid);
        session.connect();
        break;
      }
      case "media":
        if (msg.media?.payload) {
          session.sendUserAudioPcm(msg.media.payload);
        }
        break;
      case "stop":
        logger.info({ streamSid: msg.streamSid, callSid }, "phone-stream call ended");
        session.close();
        ws.close();
        break;
      case "error":
        logger.warn({ error: msg.error, callSid }, "twilio media stream error");
        break;
      default:
        break;
    }
  });

  ws.on("close", () => {
    session.close();
  });
}

/**
 * Convenience TwiML endpoint: point your Twilio number's "A call comes in"
 * webhook here (POST) and it hands the call straight to the realtime bridge.
 * Requires PUBLIC_BASE_URL (e.g. https://api.yourdomain.com) so the TwiML
 * contains a reachable wss: URL, and PHONE_STREAM_SECRET for the bridge.
 */
export const phoneTwimlRouter: IRouter = Router();

phoneTwimlRouter.get("/phone/twiml", handleTwiml);
phoneTwimlRouter.post("/phone/twiml", handleTwiml);

function handleTwiml(_req: Request, res: Response): void {
  const baseUrl = process.env.PUBLIC_BASE_URL;
  if (!baseUrl) {
    res.status(500).send("PUBLIC_BASE_URL is not configured");
    return;
  }
  if (!STREAM_SECRET) {
    res.status(500).send("PHONE_STREAM_SECRET is not configured");
    return;
  }
  const wssUrl = `${baseUrl.replace(/^http/, "ws")}${WS_PATH}?token=${encodeURIComponent(STREAM_SECRET)}`;
  res
    .status(200)
    .type("text/xml")
    .send(
      `<?xml version="1.0" encoding="UTF-8"?>\n<Response><Connect><Stream url="${wssUrl}" /></Connect></Response>`,
    );
}
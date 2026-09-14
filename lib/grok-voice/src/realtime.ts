import WebSocket from "ws";
import {
  XAI_API_KEY,
  XAI_REALTIME_WS_URL,
  XAI_VOICE_AGENT_ID,
  XAI_VOICE_MODEL,
} from "./client";

export const REALTIME_PCM_SAMPLE_RATE = 16000;

export type RealtimeEvent = Record<string, unknown> & { type: string };

export interface GrokRealtimeSessionOpts {
  /** When true (default), bind the hosted console agent so voice/tools match the phone line. */
  useAgent?: boolean;
  instructions: string;
  voice?: string;
  /** server_vad silence before the turn is considered done. */
  silenceDurationMs?: number;
  tools?: Record<string, unknown>[];
  onEvent: (event: RealtimeEvent) => void;
  onAudio: (pcm: Buffer) => void;
  onError: (err: Error) => void;
  onClose?: () => void;
}

/**
 * Server-side wrapper around xAI's Speech-to-Speech Realtime WebSocket
 * (`wss://api.x.ai/v1/realtime`). The API key stays here — callers proxy a
 * Clerk-authenticated browser socket through this class.
 *
 * Audio: 16 kHz PCM16LE mono, binary frames both directions (session.update
 * sets `audio.*.transport = "binary"`). JSON events still carry transcripts,
 * function calls, and lifecycle.
 */
export class GrokRealtimeSession {
  private ws: WebSocket;
  private closed = false;
  private opened = false;
  private queue: Array<string | Buffer> = [];
  readonly ready: Promise<void>;

  constructor(opts: GrokRealtimeSessionOpts) {
    const useAgent = opts.useAgent !== false;
    const params = new URLSearchParams();
    if (useAgent && XAI_VOICE_AGENT_ID) {
      params.set("agent_id", XAI_VOICE_AGENT_ID);
    } else {
      params.set("model", XAI_VOICE_MODEL);
    }

    this.ws = new WebSocket(`${XAI_REALTIME_WS_URL}?${params.toString()}`, {
      headers: { Authorization: `Bearer ${XAI_API_KEY}` },
    });

    this.ready = new Promise((resolve, reject) => {
      this.ws.once("open", () => {
        this.opened = true;
        this.flush();
        this.updateSession({
          instructions: opts.instructions,
          voice: opts.voice ?? "eve",
          turn_detection: {
            type: "server_vad",
            silence_duration_ms: opts.silenceDurationMs ?? 800,
            threshold: 0.85,
            prefix_padding_ms: 333,
          },
          audio: {
            input: {
              format: { type: "audio/pcm", rate: REALTIME_PCM_SAMPLE_RATE },
              transport: "binary",
            },
            output: {
              format: { type: "audio/pcm", rate: REALTIME_PCM_SAMPLE_RATE },
              transport: "binary",
            },
          },
          ...(opts.tools && opts.tools.length > 0 ? { tools: opts.tools } : {}),
        });
        resolve();
      });
      this.ws.once("error", (err) => {
        if (!this.opened) reject(err);
      });
    });

    this.ws.on("message", (data: WebSocket.RawData, isBinary: boolean) => {
      if (isBinary) {
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
        if (buf.length > 0) opts.onAudio(buf);
        return;
      }
      try {
        const parsed = JSON.parse(data.toString()) as RealtimeEvent;
        if (typeof parsed?.type !== "string") return;

        if (parsed.type === "response.output_audio.delta" || parsed.type === "response.audio.delta") {
          const delta = typeof parsed.delta === "string" ? parsed.delta : "";
          if (delta) opts.onAudio(Buffer.from(delta, "base64"));
        }

        if (parsed.type === "error") {
          const errObj = parsed.error;
          const message =
            errObj && typeof errObj === "object" && "message" in errObj && typeof (errObj as { message: unknown }).message === "string"
              ? (errObj as { message: string }).message
              : typeof parsed.message === "string"
                ? parsed.message
                : "Voice agent error";
          opts.onError(new Error(message));
        }

        opts.onEvent(parsed);
      } catch (err) {
        opts.onError(err instanceof Error ? err : new Error("Failed to parse realtime event"));
      }
    });

    this.ws.on("error", (err: Error) => {
      if (this.opened) opts.onError(err);
    });

    this.ws.on("close", () => {
      this.closed = true;
      opts.onClose?.();
    });
  }

  updateSession(session: Record<string, unknown>): void {
    this.sendEvent({ type: "session.update", session });
  }

  sendEvent(event: Record<string, unknown>): void {
    this.sendRaw(JSON.stringify(event));
  }

  /** Raw PCM16LE mono at REALTIME_PCM_SAMPLE_RATE. */
  sendAudio(chunk: Buffer): void {
    if (this.closed) return;
    this.sendRaw(chunk);
  }

  createResponse(): void {
    this.sendEvent({ type: "response.create" });
  }

  cancelResponse(): void {
    this.sendEvent({ type: "response.cancel" });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.ws.close();
    } catch {
      /* already closed */
    }
  }

  private sendRaw(data: string | Buffer): void {
    if (this.closed) return;
    if (this.opened && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(data);
      return;
    }
    this.queue.push(data);
  }

  private flush(): void {
    if (this.ws.readyState !== WebSocket.OPEN) return;
    for (const item of this.queue) this.ws.send(item);
    this.queue = [];
  }
}

export function eventText(event: RealtimeEvent, ...keys: string[]): string {
  for (const key of keys) {
    const value = event[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return "";
}

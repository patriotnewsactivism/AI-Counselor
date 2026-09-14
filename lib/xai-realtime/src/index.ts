import WebSocket from "ws";
import { XAI_API_KEY, realtimeWsUrl, XAI_REALTIME_MODEL } from "./client";

export { XAI_API_KEY, XAI_REALTIME_MODEL, realtimeWsUrl };

/** Custom function tool shape accepted in session.update (xAI Realtime API). */
export interface XaiFunctionTool {
  type: "function";
  name: string;
  description: string;
  /** JSON Schema object describing the arguments. */
  parameters: Record<string, unknown>;
}

export interface XaiRealtimeSessionOptions {
  /** Console-configured agent (brings its console-side tools/config). */
  agentId?: string;
  /** Raw model name; defaults to grok-voice-latest when agentId is unset. */
  model?: string;
  /** Voice ID, e.g. "eve" (see xAI's built-in voice roster). */
  voice?: string;
  /**
   * Audio codec/sample-rate overrides. Defaults to 24 kHz PCM16 in/out over
   * base64 JSON transport. A telephony bridge (Twilio, 8 kHz G.711 μ-law)
   * should pass pcmu at 8000 so no transcoding is needed.
   */
  audio?: {
    input?: { format: { type: "audio/pcm" | "audio/pcmu" | "audio/pcma" | "audio/opus"; rate?: number } };
    output?: { format: { type: "audio/pcm" | "audio/pcmu" | "audio/pcma" | "audio/opus"; rate?: number } };
  };
  /** System prompt. Can be replaced mid-session via updateInstructions(). */
  instructions?: string;
  tools?: XaiFunctionTool[];
  /** Base64 PCM16 assistant audio deltas (JSON transport; 24 kHz default). */
  onAudioDelta?: (base64Pcm: string) => void;
  /** Raw binary frames when output.transport is "binary". */
  onBinaryAudio?: (chunk: Buffer) => void;
  /** Streaming assistant speech-to-text deltas. */
  onAssistantTranscriptDelta?: (delta: string) => void;
  /** Final transcript of a user turn (typed text or server-transcribed voice). */
  onUserTranscript?: (text: string) => void;
  /**
   * Fired when the model finishes a turn that produced no pending tool calls.
   * cancelled is true when the response was cut off (e.g. the user spoke over
   * the assistant) — callers typically skip persisting a cancelled turn.
   */
  onAssistantTurnComplete?: (text: string, cancelled: boolean) => void;
  /**
   * Invoked for every function call the model makes. Return the tool's
   * output text (this is what the model will read next).
   *
   * xAI's contract (per its docs): a batch of parallel calls arrives as
   * multiple response.function_call_arguments.done events before the
   * response ends — the client must resolve ALL of them, submit one
   * function_call_output item per call, and only then send a single
   * response.create. This class implements exactly that flow.
   */
  onFunctionCall?: (name: string, args: Record<string, unknown>) => Promise<string>;
  /** The server-assigned conversation id (from conversation.created). */
  onSessionId?: (id: string) => void;
  /** Fired once the socket is open and session.update has been sent — the
   * safe point to start sending user input. */
  onReady?: () => void;
  /** Every parsed server event (for logging/debugging). */
  onRawEvent?: (event: Record<string, unknown>) => void;
  /** Max ms to wait for the socket to open; emits an error on timeout. */
  connectionTimeoutMs?: number;
  onError?: (err: Error) => void;
  onClose?: () => void;
}

interface PendingCall {
  callId: string;
  name: string;
  args: Record<string, unknown>;
}

/**
 * Thin, typed wrapper around xAI's realtime speech-to-speech WebSocket
 * (wss://api.x.ai/v1/realtime). Server-side only — the API key header must
 * never be exposed to a browser; the web app should connect through a
 * server-side media bridge instead (browsers authenticate with an ephemeral
 * token, not a raw key).
 *
 * Defaults: server-side VAD turn detection, 24 kHz PCM16 audio in/out over
 * base64 JSON transport, voice "eve". All defaults are overridable.
 */
export class XaiRealtimeSession {
  private ws: WebSocket | null = null;
  private closed = false;
  private assistantTranscript = "";
  private pendingCalls: PendingCall[] = [];
  private connectTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly opts: XaiRealtimeSessionOptions) {}

  connect(): void {
    if (this.ws) return;
    this.closed = false;
    this.assistantTranscript = "";
    this.pendingCalls = [];

    const url = realtimeWsUrl({
      agentId: this.opts.agentId,
      model: this.opts.model,
    });
    console.log(`[xai-realtime] connecting to ${url}`);
    this.ws = new WebSocket(url, {
      headers: { Authorization: `Bearer ${XAI_API_KEY}` },
    });
    console.log(`[xai-realtime] ws constructed, readyState=${this.ws.readyState}`);

    this.ws.on("open", () => {
      console.log("[xai-realtime] socket open event");
      if (this.connectTimer) {
        clearTimeout(this.connectTimer);
        this.connectTimer = null;
      }
      this.onOpen();
    });
    this.ws.on("message", (data: WebSocket.RawData) => {
      const preview = Buffer.isBuffer(data) ? data.toString("utf8").slice(0, 80) : String(data).slice(0, 80);
      console.log(`[xai-realtime] message: ${preview}`);
      this.onMessage(data);
    });
    this.ws.on("error", (err: Error) => {
      console.log(`[xai-realtime] socket error: ${err.message}`);
      this.opts.onError?.(err);
    });
    this.ws.on("close", (code: number, reason: Buffer) => {
      console.log(`[xai-realtime] socket close: code=${code} reason=${reason.toString()}`);
      this.closed = true;
      this.opts.onClose?.();
    });

    // Surface a stalled handshake instead of hanging silently forever
    // (seen when `ws` is esbuild-bundled: no open, no error, no close).
    this.connectTimer = setTimeout(() => {
      if (this.closed || this.ws?.readyState === WebSocket.OPEN) return;
      this.opts.onError?.(
        new Error(
          `Timed out connecting to xAI realtime (readyState ${this.ws?.readyState ?? "?"}, url ${url})`,
        ),
      );
      this.ws?.close();
    }, this.opts.connectionTimeoutMs ?? 10000);
  }

  /** Replaces the system prompt for all subsequent turns. */
  updateInstructions(instructions: string): void {
    this.send({ type: "session.update", session: { instructions } });
  }

  /**
   * Sends a text user turn. With autoRespond (default), also requests the
   * model's answer immediately. Pass false when batching the item with other
   * work before triggering the model.
   */
  sendUserText(text: string, autoRespond = true): void {
    this.send({
      type: "conversation.item.create",
      item: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text }],
      },
    });
    this.onUserText(text);
    if (autoRespond) this.send({ type: "response.create" });
  }

  /** Appends a base64 PCM16 chunk of the caller's mic audio. */
  sendUserAudioPcm(base64Pcm: string): void {
    this.send({ type: "input_audio_buffer.append", audio: base64Pcm });
  }

  /** Ends the current audio turn manually (for manual turn detection). */
  commitInputAudio(): void {
    this.send({ type: "input_audio_buffer.commit" });
  }

  /** Discards all buffered-but-uncommitted input audio. */
  clearInputAudio(): void {
    this.send({ type: "input_audio_buffer.clear" });
  }

  /**
   * Speaks a hard-coded, TTS-synthesized line without involving the model
   * (xAI extension; scripted greetings, disclaimers, IVR prompts). Do NOT
   * send response.create after this — the force_message IS the turn.
   */
  forceMessage(text: string, interruptible = false): void {
    this.send({
      type: "conversation.item.create",
      item: {
        type: "force_message",
        role: "assistant",
        interruptible,
        content: [{ type: "output_text", text }],
      },
    });
  }

  close(): void {
    this.closed = true;
    if (this.connectTimer) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
    this.ws?.close();
    this.ws = null;
  }

  private onOpen(): void {
    const { voice, instructions, tools, audio } = this.opts;
    this.send({
      type: "session.update",
      session: {
        voice: voice ?? "eve",
        instructions,
        tools,
        // Manual turns only. server_vad is what makes live agents barge in
        // on a pause; Anna waits for the sign-off keyword instead.
        turn_detection: null,
        audio: {
          input: audio?.input ?? { format: { type: "audio/pcm", rate: 24000 } },
          output: audio?.output ?? { format: { type: "audio/pcm", rate: 24000 } },
        },
      },
    });
    this.opts.onReady?.();
  }

  private onMessage(data: WebSocket.RawData): void {
    if (Buffer.isBuffer(data)) {
      this.opts.onBinaryAudio?.(data);
      return;
    }

    let event: { type?: string; [key: string]: unknown };
    try {
      event = JSON.parse(data.toString());
    } catch {
      this.opts.onError?.(new Error("Non-JSON message from realtime server"));
      return;
    }

    this.opts.onRawEvent?.(event);

    switch (event.type) {
      case "conversation.created": {
        const id = (event.conversation as { id?: string } | undefined)?.id;
        if (id) this.opts.onSessionId?.(id);
        break;
      }
      case "conversation.item.created": {
        const item = event.item as
          | { type?: string; role?: string; content?: { type?: string; text?: string }[] }
          | undefined;
        if (item?.type === "message" && item.role === "user" && item.content) {
          const text = item.content
            .filter((c) => c.type === "input_text" && c.text)
            .map((c) => c.text)
            .join(" ");
          if (text) this.onUserText(text);
        }
        break;
      }
      case "conversation.item.input_audio_transcription.completed": {
        const transcript = event.transcript;
        if (typeof transcript === "string" && transcript.trim()) {
          this.onUserText(transcript);
        }
        break;
      }
      case "response.output_audio.delta": {
        if (typeof event.delta === "string") this.opts.onAudioDelta?.(event.delta);
        break;
      }
      case "response.output_audio_transcript.delta": {
        if (typeof event.delta === "string" && event.delta) {
          this.assistantTranscript += event.delta;
          this.opts.onAssistantTranscriptDelta?.(event.delta);
        }
        break;
      }
      case "response.function_call_arguments.done": {
        const name = event.name;
        const callId = event.call_id;
        if (typeof name === "string" && typeof callId === "string") {
          this.pendingCalls.push({
            callId,
            name,
            args: this.parseArguments(event.arguments),
          });
        }
        break;
      }
      case "response.done": {
        if (this.pendingCalls.length > 0) {
          // The model just finished emitting a (possibly parallel) batch of
          // tool calls — resolve them all, then continue the conversation.
          void this.resolveToolCalls();
          return;
        }
        const status = (event.response as { status?: string } | undefined)?.status;
        const cancelled = status === "cancelled" || status === "incomplete" || status === "failed";
        const text = this.assistantTranscript.trim() || this.extractResponseText(event.response);
        this.assistantTranscript = "";
        this.opts.onAssistantTurnComplete?.(text, cancelled);
        break;
      }
      case "error": {
        const message = (event.error as { message?: string } | undefined)?.message ?? event.message;
        this.opts.onError?.(new Error(typeof message === "string" ? message : "Realtime API error"));
        break;
      }
      default:
        break;
    }
  }

  private onUserText(text: string): void {
    const trimmed = text.trim();
    if (trimmed) this.opts.onUserTranscript?.(trimmed);
  }

  private parseArguments(raw: unknown): Record<string, unknown> {
    if (typeof raw !== "string" || !raw.trim()) return {};
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }

  /** Best-effort final transcript from response.done's output items. */
  private extractResponseText(response: unknown): string {
    const output = (response as { output?: unknown[] } | undefined)?.output;
    if (!Array.isArray(output)) return "";
    const parts: string[] = [];
    for (const item of output) {
      const content = (item as { content?: { type?: string; text?: string; transcript?: string }[] })?.content;
      if (!Array.isArray(content)) continue;
      for (const c of content) {
        const text = c.text ?? c.transcript;
        if (typeof text === "string" && text.trim()) parts.push(text);
      }
    }
    return parts.join("\n");
  }

  private async resolveToolCalls(): Promise<void> {
    const calls = this.pendingCalls;
    this.pendingCalls = [];

    const outputs = await Promise.all(
      calls.map(async (call) => {
        try {
          const output = this.opts.onFunctionCall
            ? await this.opts.onFunctionCall(call.name, call.args)
            : `No handler registered for tool "${call.name}".`;
          return { call_id: call.callId, output };
        } catch (err) {
          return {
            call_id: call.callId,
            output: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }),
          };
        }
      }),
    );

    for (const output of outputs) {
      this.send({
        type: "conversation.item.create",
        item: { type: "function_call_output", call_id: output.call_id, output: output.output },
      });
    }
    this.send({ type: "response.create" });
  }

  private send(payload: unknown): void {
    if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify(payload));
  }
}
import { forwardRef, useImperativeHandle, useRef, useState } from "react";

/**
 * Live voice capture for `/ws/voice-stream`.
 *
 * Streams raw mic PCM to the API, which proxies it to xAI's Speech-to-Speech
 * Realtime API (hosted Voice Agent). Assistant audio comes back as PCM16LE
 * 16 kHz frames (not MPEG). Transcripts are persisted server-side.
 *
 * Protocol:
 *   Client -> server: binary PCM16LE mono 16kHz frames, plus
 *                      {type:"barge-in"} JSON control frames.
 *   Server -> client: {type:"session-ready", sampleRate, encoding}
 *                      {type:"transcript", text, isFinal}
 *                      {type:"assistant-sentence", text}
 *                      {type:"speech-started"}
 *                      {type:"assistant-done"}
 *                      {type:"error", message}
 *                      <binary PCM16LE frames>
 */

export type StreamTurnState = "idle" | "connecting" | "listening" | "speaking" | "error";

export interface VoiceStreamRecorderHandle {
  /** conversationId must be the freshly-resolved id (e.g. from
   * ensureConversation()), passed directly rather than as a prop, since
   * async navigation to a brand-new conversation's URL would otherwise
   * still be stale at the instant start() runs. */
  start: (conversationId: number) => Promise<void>;
  stop: () => void;
}

interface VoiceStreamRecorderProps {
  /** Base WS URL for the API, e.g. wss://therapist-api.up.railway.app (no path). */
  wsBaseUrl: string;
  /** Returns a fresh Clerk session JWT, or null if unavailable. */
  getToken: () => Promise<string | null>;
  onTurnStateChange?: (state: StreamTurnState) => void;
  onTranscript?: (text: string, isFinal: boolean) => void;
  onAssistantSentence?: (text: string) => void;
  /** Fired once the assistant has finished a full reply -- caller should
   * refetch/invalidate the messages list, since messages are persisted
   * server-side regardless of transport. */
  onAssistantDone?: () => void;
  onError?: (message: string) => void;
}

type ServerEvent =
  | { type: "session-ready"; sampleRate?: number; encoding?: string }
  | { type: "transcript"; text: string; isFinal: boolean }
  | { type: "assistant-sentence"; text: string }
  | { type: "speech-started" }
  | { type: "assistant-done" }
  | { type: "error"; message: string };

const TARGET_SAMPLE_RATE = 16000;
const SCRIPT_PROCESSOR_BUFFER_SIZE = 4096;

/** Downsamples a Float32 buffer from `inRate` to 16kHz and converts to
 * signed 16-bit PCM, little-endian. Simple linear-interpolation resampler. */
function floatTo16kPcm(input: Float32Array, inRate: number): ArrayBuffer {
  if (inRate === TARGET_SAMPLE_RATE) {
    const buffer = new ArrayBuffer(input.length * 2);
    const view = new DataView(buffer);
    for (let i = 0; i < input.length; i += 1) {
      const sample = Math.max(-1, Math.min(1, input[i]));
      view.setInt16(i * 2, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
    }
    return buffer;
  }

  const ratio = inRate / TARGET_SAMPLE_RATE;
  const outLength = Math.floor(input.length / ratio);
  const buffer = new ArrayBuffer(outLength * 2);
  const view = new DataView(buffer);
  for (let i = 0; i < outLength; i += 1) {
    const srcIndex = i * ratio;
    const srcIndexFloor = Math.floor(srcIndex);
    const srcIndexCeil = Math.min(srcIndexFloor + 1, input.length - 1);
    const frac = srcIndex - srcIndexFloor;
    const sample = input[srcIndexFloor] * (1 - frac) + input[srcIndexCeil] * frac;
    const clamped = Math.max(-1, Math.min(1, sample));
    view.setInt16(i * 2, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
  }
  return buffer;
}

function pcm16ToFloat32(pcm: ArrayBuffer): Float32Array {
  const int16 = new Int16Array(pcm);
  const float32 = new Float32Array(int16.length);
  for (let i = 0; i < int16.length; i += 1) float32[i] = int16[i] / 32768;
  return float32;
}

export const VoiceStreamRecorder = forwardRef<VoiceStreamRecorderHandle, VoiceStreamRecorderProps>(
  function VoiceStreamRecorder(
    { wsBaseUrl, getToken, onTurnStateChange, onTranscript, onAssistantSentence, onAssistantDone, onError },
    ref,
  ) {
    const [, setTurnStateState] = useState<StreamTurnState>("idle");
    const wsRef = useRef<WebSocket | null>(null);
    const streamRef = useRef<MediaStream | null>(null);
    const audioContextRef = useRef<AudioContext | null>(null);
    const processorRef = useRef<ScriptProcessorNode | null>(null);
    const sourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
    const silentGainRef = useRef<GainNode | null>(null);
    const activeRef = useRef(false);
    const playingSourcesRef = useRef<AudioBufferSourceNode[]>([]);
    const nextPlayTimeRef = useRef(0);
    const isPlayingRef = useRef(false);

    const setTurnState = (next: StreamTurnState) => {
      setTurnStateState(next);
      onTurnStateChange?.(next);
    };

    const stopPlayback = () => {
      for (const src of playingSourcesRef.current) {
        try { src.stop(); } catch { /* already stopped */ }
      }
      playingSourcesRef.current = [];
      nextPlayTimeRef.current = 0;
      isPlayingRef.current = false;
    };

    const releaseAudioCapture = () => {
      stopPlayback();
      processorRef.current?.disconnect();
      processorRef.current = null;
      silentGainRef.current?.disconnect();
      silentGainRef.current = null;
      sourceRef.current?.disconnect();
      sourceRef.current = null;
      streamRef.current?.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
      const context = audioContextRef.current;
      audioContextRef.current = null;
      if (context && context.state !== "closed") {
        void context.close().catch(() => undefined);
      }
    };

    const playPcmChunk = (pcm: ArrayBuffer) => {
      const ctx = audioContextRef.current;
      if (!ctx || !activeRef.current) return;
      const float32 = pcm16ToFloat32(pcm);
      if (float32.length === 0) return;

      const buffer = ctx.createBuffer(1, float32.length, TARGET_SAMPLE_RATE);
      buffer.getChannelData(0).set(float32);
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      src.connect(ctx.destination);

      const now = ctx.currentTime;
      if (nextPlayTimeRef.current < now) nextPlayTimeRef.current = now;
      src.start(nextPlayTimeRef.current);
      nextPlayTimeRef.current += buffer.duration;
      playingSourcesRef.current.push(src);
      isPlayingRef.current = true;
      setTurnState("speaking");

      src.onended = () => {
        playingSourcesRef.current = playingSourcesRef.current.filter((node) => node !== src);
        if (playingSourcesRef.current.length === 0) {
          isPlayingRef.current = false;
          if (activeRef.current) setTurnState("listening");
        }
      };
    };

    const stop = () => {
      activeRef.current = false;
      wsRef.current?.close();
      wsRef.current = null;
      releaseAudioCapture();
      setTurnState("idle");
    };

    const start = async (conversationId: number) => {
      if (activeRef.current) return;
      setTurnState("connecting");
      try {
        const token = await getToken();
        if (!token) {
          onError?.("Not signed in.");
          setTurnState("error");
          return;
        }

        const stream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        });
        streamRef.current = stream;

        const AudioContextClass = window.AudioContext || (window as typeof window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (!AudioContextClass) throw new Error("AudioContext unavailable");
        const context = new AudioContextClass();
        await context.resume();
        audioContextRef.current = context;
        nextPlayTimeRef.current = 0;

        const wsUrl = `${wsBaseUrl}/ws/voice-stream?conversationId=${encodeURIComponent(String(conversationId))}&token=${encodeURIComponent(token)}`;
        const ws = new WebSocket(wsUrl);
        ws.binaryType = "arraybuffer";
        wsRef.current = ws;

        ws.onopen = () => {
          activeRef.current = true;
          setTurnState("listening");

          const source = context.createMediaStreamSource(stream);
          sourceRef.current = source;
          const processor = context.createScriptProcessor(SCRIPT_PROCESSOR_BUFFER_SIZE, 1, 1);
          processorRef.current = processor;
          processor.onaudioprocess = (event) => {
            if (!activeRef.current || ws.readyState !== WebSocket.OPEN) return;
            const input = event.inputBuffer.getChannelData(0);
            const pcm = floatTo16kPcm(input, context.sampleRate);
            ws.send(pcm);
          };
          source.connect(processor);
          // ScriptProcessor only runs when connected to destination; keep
          // gain at 0 so the mic isn't played back through the speakers.
          const silent = context.createGain();
          silent.gain.value = 0;
          silentGainRef.current = silent;
          processor.connect(silent);
          silent.connect(context.destination);
        };

        ws.onmessage = (event) => {
          if (typeof event.data !== "string") {
            playPcmChunk(event.data as ArrayBuffer);
            return;
          }
          let parsed: ServerEvent;
          try {
            parsed = JSON.parse(event.data) as ServerEvent;
          } catch {
            return;
          }
          if (parsed.type === "session-ready") {
            return;
          }
          if (parsed.type === "transcript") {
            onTranscript?.(parsed.text, parsed.isFinal);
          } else if (parsed.type === "assistant-sentence") {
            onAssistantSentence?.(parsed.text);
          } else if (parsed.type === "speech-started") {
            stopPlayback();
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: "barge-in" }));
            }
            if (activeRef.current) setTurnState("listening");
          } else if (parsed.type === "assistant-done") {
            onAssistantDone?.();
            if (!isPlayingRef.current && activeRef.current) setTurnState("listening");
          } else if (parsed.type === "error") {
            onError?.(parsed.message);
          }
        };

        ws.onerror = () => {
          onError?.("Voice connection error.");
        };

        ws.onclose = () => {
          if (activeRef.current) {
            activeRef.current = false;
            releaseAudioCapture();
            setTurnState("idle");
          }
        };
      } catch (err) {
        console.error("Failed to start live voice stream", err);
        onError?.(err instanceof Error ? err.message : "Could not start the microphone.");
        releaseAudioCapture();
        setTurnState("error");
      }
    };

    useImperativeHandle(ref, () => ({ start, stop }));

    return null;
  },
);

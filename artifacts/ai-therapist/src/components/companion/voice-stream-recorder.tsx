import { forwardRef, useImperativeHandle, useRef, useState } from "react";

/**
 * Live voice capture for `/ws/voice-stream`.
 *
 * Streams raw mic PCM to the API. The server transcribes continuously and
 * only generates a reply after the sign-off keyword — it does not barge in
 * on pauses. Assistant audio comes back as MPEG frames.
 *
 * Protocol:
 *   Client -> server: binary PCM16LE mono 16kHz frames.
 *   Server -> client: {type:"transcript", text, isFinal}
 *                      {type:"assistant-sentence", text}
 *                      {type:"assistant-done"}
 *                      {type:"error", message}
 *                      <binary audio/mpeg frame(s)>
 */

export type StreamTurnState = "idle" | "connecting" | "listening" | "speaking" | "error";

export interface VoiceStreamRecorderHandle {
  start: (conversationId: number) => Promise<void>;
  stop: () => void;
}

interface VoiceStreamRecorderProps {
  wsBaseUrl: string;
  getToken: () => Promise<string | null>;
  onTurnStateChange?: (state: StreamTurnState) => void;
  onTranscript?: (text: string, isFinal: boolean) => void;
  onAssistantSentence?: (text: string) => void;
  onAssistantDone?: () => void;
  onError?: (message: string) => void;
}

type ServerEvent =
  | { type: "transcript"; text: string; isFinal: boolean }
  | { type: "assistant-sentence"; text: string }
  | { type: "assistant-done" }
  | { type: "error"; message: string };

const TARGET_SAMPLE_RATE = 16000;
const SCRIPT_PROCESSOR_BUFFER_SIZE = 4096;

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
    const playbackQueueRef = useRef<Blob[]>([]);
    const playbackAudioRef = useRef<HTMLAudioElement | null>(null);
    const isPlayingRef = useRef(false);
    const activeRef = useRef(false);

    const setTurnState = (next: StreamTurnState) => {
      setTurnStateState(next);
      onTurnStateChange?.(next);
    };

    const releaseAudioCapture = () => {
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

    const playNextInQueue = () => {
      if (isPlayingRef.current) return;
      const next = playbackQueueRef.current.shift();
      if (!next) return;
      isPlayingRef.current = true;
      setTurnState("speaking");
      const url = URL.createObjectURL(next);
      const audio = playbackAudioRef.current ?? new Audio();
      playbackAudioRef.current = audio;
      audio.src = url;
      audio.onended = () => {
        URL.revokeObjectURL(url);
        isPlayingRef.current = false;
        if (playbackQueueRef.current.length > 0) {
          playNextInQueue();
        } else if (activeRef.current) {
          setTurnState("listening");
        }
      };
      void audio.play().catch((err) => {
        console.error("Failed to play assistant audio chunk", err);
        isPlayingRef.current = false;
      });
    };

    const stop = () => {
      activeRef.current = false;
      wsRef.current?.close();
      wsRef.current = null;
      playbackQueueRef.current = [];
      if (playbackAudioRef.current) {
        playbackAudioRef.current.pause();
        playbackAudioRef.current.src = "";
      }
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
          const silent = context.createGain();
          silent.gain.value = 0;
          silentGainRef.current = silent;
          processor.connect(silent);
          silent.connect(context.destination);
        };

        ws.onmessage = (event) => {
          if (typeof event.data !== "string") {
            const blob = new Blob([event.data as ArrayBuffer], { type: "audio/mpeg" });
            playbackQueueRef.current.push(blob);
            playNextInQueue();
            return;
          }
          let parsed: ServerEvent;
          try {
            parsed = JSON.parse(event.data) as ServerEvent;
          } catch {
            return;
          }
          if (parsed.type === "transcript") {
            onTranscript?.(parsed.text, parsed.isFinal);
          } else if (parsed.type === "assistant-sentence") {
            onAssistantSentence?.(parsed.text);
          } else if (parsed.type === "assistant-done") {
            onAssistantDone?.();
            if (playbackQueueRef.current.length === 0 && !isPlayingRef.current && activeRef.current) {
              setTurnState("listening");
            }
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

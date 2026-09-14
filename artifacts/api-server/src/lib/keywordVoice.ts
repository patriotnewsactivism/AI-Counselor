import { eq } from "drizzle-orm";
import { db, voiceProfilesTable, type Profile } from "@workspace/db";
import { identifyOrEnrollSpeaker } from "@workspace/gemini";
import {
  GrokTranscriptionStream,
  synthesizeSpeechGrok,
  type GrokTranscriptEvent,
} from "@workspace/grok-voice";
import { runCompanionExchangePipelined } from "./companionExchange";
import { pcm16ToMulaw } from "./g711";
import { logger } from "./logger";

/**
 * Keyword-gated companion voice.
 *
 * The live S2S agents (xAI Voice Agent, Gemini Live) treat a pause as "your
 * turn" and barge in. This session does the opposite: Grok STT keeps
 * transcribing, we accumulate, and we only generate a reply when the caller
 * says the sign-off word (default "over"). The model never self-starts.
 *
 * Used by both the browser WebSocket (`/ws/voice-stream`) and the phone
 * bridge (`/realtime/phone`). TTS is MP3 for the browser and μ-law 8 kHz
 * for telephony.
 */

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function splitOnTriggerWord(text: string, trigger: string): string | null {
  if (!trigger) return null;
  const match = new RegExp(`\\b${escapeRegExp(trigger)}\\b[.,!?]*\\s*$`, "i").exec(text);
  if (!match) return null;
  return text.slice(0, match.index).trim();
}

const DIGIT_WORDS: Record<string, string> = {
  zero: "0",
  oh: "0",
  o: "0",
  one: "1",
  two: "2",
  three: "3",
  four: "4",
  five: "5",
  six: "6",
  seven: "7",
  eight: "8",
  nine: "9",
};

/** Pull a 6-digit access code out of a transcript ("624918" or "six two four…"). */
export function extractAccessCode(text: string): string | null {
  const compact = text.replace(/\D/g, "");
  const six = compact.match(/(\d{6})/);
  if (six) return six[1]!;

  const words = text.toLowerCase().replace(/[^a-z\s]/g, " ").split(/\s+/).filter(Boolean);
  let digits = "";
  for (const word of words) {
    const d = DIGIT_WORDS[word];
    if (d) digits += d;
  }
  return digits.length === 6 ? digits : null;
}

export interface KeywordVoiceHandlers {
  onTranscript?: (text: string, isFinal: boolean) => void;
  onAssistantSentence?: (text: string) => void;
  onAssistantAudio: (audio: Buffer, mimeType: string) => void;
  onAssistantDone?: () => void;
  onError?: (message: string) => void;
}

export interface KeywordVoiceSession {
  sendPcm16k: (chunk: Buffer) => void;
  /** Speak a scripted line (greeting, code prompt) without an LLM turn. */
  speak: (text: string) => Promise<void>;
  /** Run a full companion turn (persist + memories + spoken reply). */
  startTurn: (userContent: string) => Promise<void>;
  cancelSpeaking: () => void;
  close: () => void;
  get speaking(): boolean;
}

export function createKeywordVoiceSession(opts: {
  conversationId: number;
  userId: string;
  profile: Profile;
  keyword: string;
  tts: "mp3" | "mulaw8k";
  voice?: string;
  handlers: KeywordVoiceHandlers;
}): KeywordVoiceSession {
  const keyword = (opts.keyword.trim() || "over").toLowerCase();
  const voice = opts.voice ?? "eve";
  let pendingTranscript = "";
  let utteranceChunks: Buffer[] = [];
  let responding = false;
  let cancelled = false;
  let closed = false;

  const stt = new GrokTranscriptionStream({
    sampleRate: 16000,
    onTranscript: (event: GrokTranscriptEvent) => {
      opts.handlers.onTranscript?.(event.text, event.isFinal);
      if (!event.isFinal || !event.text.trim()) return;

      const combined = pendingTranscript
        ? `${pendingTranscript} ${event.text.trim()}`.trim()
        : event.text.trim();

      const said = splitOnTriggerWord(combined, keyword);
      if (said === null) {
        pendingTranscript = combined;
        return;
      }

      pendingTranscript = "";
      const audioBuffer = Buffer.concat(utteranceChunks);
      utteranceChunks = [];

      if (responding) {
        // Caller used the keyword to cut her off — she never barges in on
        // them; they can stop her. An empty hang-up just silences her.
        cancelled = true;
        responding = false;
        if (!said) return;
      }

      if (said) void handleTurn(said, audioBuffer);
    },
    onError: (err) => {
      logger.warn({ err }, "Keyword-voice STT error");
      opts.handlers.onError?.("Speech recognition error");
    },
  });

  async function identifySpeaker(audioBuffer: Buffer, transcript: string): Promise<string | null> {
    if (audioBuffer.length < 16000) return null;
    try {
      const enrolled = await db
        .select({
          id: voiceProfilesTable.id,
          name: voiceProfilesTable.name,
          sampleAudio: voiceProfilesTable.sampleAudio,
          sampleMimeType: voiceProfilesTable.sampleMimeType,
        })
        .from(voiceProfilesTable)
        .where(eq(voiceProfilesTable.userId, opts.userId));

      const result = await identifyOrEnrollSpeaker({
        profiles: enrolled,
        newAudioBase64: audioBuffer.toString("base64"),
        newMimeType: "audio/pcm",
        transcript,
      });

      if (result.matchedProfileId !== null) {
        db.update(voiceProfilesTable)
          .set({ lastHeardAt: new Date() })
          .where(eq(voiceProfilesTable.id, result.matchedProfileId))
          .execute()
          .catch(() => { /* non-critical */ });
        return result.matchedName;
      }
      return result.introducedName;
    } catch (err) {
      logger.warn({ err }, "Speaker identification failed, continuing without it");
      return null;
    }
  }

  async function synthAndSend(text: string): Promise<void> {
    if (cancelled || closed) return;
    const { audio, mimeType } = await synthesizeSpeechGrok(
      text,
      voice,
      opts.tts === "mulaw8k" ? "pcm8k" : "mp3",
    );
    if (cancelled || closed) return;
    if (opts.tts === "mulaw8k") {
      opts.handlers.onAssistantAudio(pcm16ToMulaw(audio), "audio/pcmu");
    } else {
      opts.handlers.onAssistantAudio(audio, mimeType);
    }
  }

  async function handleTurn(transcript: string, audioBuffer: Buffer): Promise<void> {
    if (responding) return;
    responding = true;
    cancelled = false;

    const speakerName = await identifySpeaker(audioBuffer, transcript);

    await runCompanionExchangePipelined(
      {
        conversationId: opts.conversationId,
        profile: opts.profile,
        userContent: transcript,
        speakerName,
      },
      (sentence) => {
        if (cancelled || closed) return;
        opts.handlers.onAssistantSentence?.(sentence);
        void synthAndSend(sentence).catch((err) => {
          logger.warn({ err }, "Keyword-voice TTS failed for sentence");
        });
      },
    );

    if (!cancelled) opts.handlers.onAssistantDone?.();
    responding = false;
  }

  async function speak(text: string): Promise<void> {
    responding = true;
    cancelled = false;
    try {
      opts.handlers.onAssistantSentence?.(text);
      await synthAndSend(text);
      if (!cancelled) opts.handlers.onAssistantDone?.();
    } finally {
      responding = false;
    }
  }

  return {
    sendPcm16k(chunk: Buffer) {
      if (closed) return;
      utteranceChunks.push(chunk);
      stt.sendAudio(chunk);
    },
    speak,
    startTurn(userContent: string) {
      return handleTurn(userContent.trim(), Buffer.alloc(0));
    },
    cancelSpeaking() {
      cancelled = true;
      pendingTranscript = "";
    },
    close() {
      closed = true;
      cancelled = true;
      stt.close();
    },
    get speaking() {
      return responding;
    },
  };
}

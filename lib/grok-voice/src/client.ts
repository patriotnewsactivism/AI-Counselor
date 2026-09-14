if (!process.env.XAI_API_KEY) {
  throw new Error(
    "XAI_API_KEY must be set. This service uses xAI's Grok streaming STT/TTS APIs.",
  );
}

export const XAI_API_KEY = process.env.XAI_API_KEY;
export const XAI_REST_BASE = "https://api.x.ai/v1";
export const XAI_STT_WS_URL = "wss://api.x.ai/v1/stt";
export const XAI_REALTIME_WS_URL = "wss://api.x.ai/v1/realtime";
/** Hosted Voice Agent id — only set if you still need the console agent.
 * Default is empty: connecting to that agent is what placed a real phone
 * call after the 6-digit verify. Anna no longer uses it. */
export const XAI_VOICE_AGENT_ID = process.env.XAI_VOICE_AGENT_ID ?? "";
export const XAI_VOICE_MODEL = process.env.XAI_VOICE_MODEL || "grok-voice-latest";

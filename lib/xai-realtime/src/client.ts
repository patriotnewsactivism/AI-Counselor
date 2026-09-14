if (!process.env.XAI_API_KEY) {
  throw new Error(
    "XAI_API_KEY must be set. This service uses xAI's realtime speech-to-speech API.",
  );
}

export const XAI_API_KEY = process.env.XAI_API_KEY;
export const XAI_REALTIME_WS_BASE = "wss://api.x.ai/v1/realtime";
/** Alias for grok-voice-think-fast-2.0 (flagship voice model). */
export const XAI_REALTIME_MODEL = "grok-voice-latest";

/**
 * Builds the realtime WebSocket URL. Either a console-configured agent
 * (agent_id, which brings the agent's console-side config with it) or a raw
 * model (model) can be driven — agent_id wins when both are given.
 *
 * conversation_id opts into session resumption: the server caches the turns
 * of that conversation and replays them on reconnect, so the model stays
 * conditioned on prior context.
 */
export function realtimeWsUrl(
  opts: { model?: string; agentId?: string; conversationId?: string } = {},
): string {
  const params = new URLSearchParams();
  if (opts.agentId) {
    params.set("agent_id", opts.agentId);
  } else {
    params.set("model", opts.model ?? XAI_REALTIME_MODEL);
  }
  if (opts.conversationId) {
    params.set("conversation_id", opts.conversationId);
  }
  const qs = params.toString();
  return qs ? `${XAI_REALTIME_WS_BASE}?${qs}` : XAI_REALTIME_WS_BASE;
}
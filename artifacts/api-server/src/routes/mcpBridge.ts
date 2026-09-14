import { Router, type IRouter } from "express";
import { PHONE_TOOLS, invokePhoneTool } from "../lib/phoneTools";

/**
 * MCP bridge for the phone-based Grok voice agent (hosted entirely on x.ai's
 * own platform, outside this codebase). That agent has zero visibility into
 * this app's Postgres by default -- this route exposes a minimal
 * Model-Context-Protocol server over Streamable HTTP so it can be wired in
 * via x.ai's console: Voice > Agents > [agent] > Connectors > Add connector
 * > Custom MCP server, pointing at this route's URL.
 *
 * Hand-implemented against the MCP spec (JSON-RPC 2.0 over a single POST
 * endpoint) rather than pulling in @modelcontextprotocol/sdk, specifically
 * to avoid touching pnpm-lock.yaml / adding a new dependency under time
 * pressure -- this is a small, self-contained protocol surface.
 *
 * Auth: two layers, both required.
 * 1. A static shared secret (MCP_BRIDGE_SECRET env var), checked via
 *    `Authorization: Bearer <secret>` -- proves the caller is x.ai's
 *    connector, not Clerk (a phone call has no Clerk session).
 * 2. A per-account 6-digit phone access code (profiles.phoneAccessCodeHash),
 *    passed as `access_code` on every tool call and looked up via
 *    getProfileByAccessCode. This is the actual "which account is this call
 *    for" identity -- the bridge secret alone only proves "this is x.ai
 *    calling," not which caller's account to use. Stateless by design (no
 *    server-side session/call tracking): the model is expected to collect
 *    the code once at the start of the call, then silently attach it to
 *    every subsequent tool call for the rest of that call, the same way
 *    it's expected to remember conversation_id after verify_caller. See
 *    AGENTS.md for the exact system-prompt wiring.
 *
 *    A code can come from Settings -> Phone Access Code (an existing Clerk
 *    account opting in), OR be self-registered: if verify_caller is given a
 *    well-formed code that doesn't match anything, it creates a brand-new,
 *    phone-only account for it on the spot (createProfileForAccessCode) and
 *    reports is_new_account so the agent knows to ask the caller's name.
 *    This means verify_caller itself never "fails" a well-formed code --
 *    there's no such thing as a wrong code, only an unclaimed one -- so
 *    brute-force lockout doesn't apply there. It still applies to every
 *    OTHER tool, which require a code that's already resolved to a profile
 *    (i.e., a call that skipped verify_caller, or a stale/malformed code).
 *
 * Voice-profile matching: xAI's Voice Agent tool-calling is text-only --
 * arguments are derived from the transcript, and there is no documented way
 * for the model to pass raw call audio into a function argument, nor a
 * webhook/export mechanism for this server to receive call audio
 * out-of-band (confirmed against xAI's docs, not assumed). True
 * voice-biometric caller identification (matching this app's existing
 * `identifyOrEnrollSpeaker` / voiceProfiles, which the web app already does
 * with real audio) is therefore not achievable over this integration. What
 * IS achievable, and what log_message's speaker_name argument does: the
 * same self-reported-name pattern speaker.ts already uses as its fallback
 * (introducedName, e.g. "Hi, I'm Sarah") -- Anna asks or infers who's
 * speaking and tags it, same as the app's existing per-message speakerName
 * column, just without an audio-backed voiceProfiles enrollment behind it.
 *
 * The tool definitions and handlers live in ../lib/phoneTools.ts, shared
 * with the self-hosted realtime agent (realtimeCompanion.ts) so both phone
 * paths behave identically.
 */

const router: IRouter = Router();

// Two agents share this one bridge (Anna the companion, and the front-desk
// receptionist) -- each has its own connector secret in its own x.ai
// console, so both are accepted here rather than forcing them to share one.
const MCP_BRIDGE_SECRET = process.env.MCP_BRIDGE_SECRET;
const MCP_BRIDGE_SECRET_2 = process.env.MCP_BRIDGE_SECRET_2;
const VALID_BRIDGE_SECRETS = [MCP_BRIDGE_SECRET, MCP_BRIDGE_SECRET_2].filter((s): s is string => Boolean(s));
const DEFAULT_PROTOCOL_VERSION = "2025-06-18";

type JsonRpcRequest = {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
};

function rpcResult(id: string | number | null | undefined, result: unknown) {
  return { jsonrpc: "2.0", id: id ?? null, result };
}

function rpcError(id: string | number | null | undefined, code: number, message: string) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

function toolText(text: string, isError = false) {
  return isError ? { content: [{ type: "text", text }], isError: true } : { content: [{ type: "text", text }] };
}

async function handleToolCall(name: string, args: Record<string, unknown> | undefined) {
  // Actual implementation lives in phoneTools.ts, shared with the
  // self-hosted realtime agent.
  const result = await invokePhoneTool(name, args ?? {});
  return toolText(result.text, result.isError);
}

// The Streamable HTTP spec lets clients open a standalone GET/SSE stream for
// server-initiated messages, and lets them DELETE to end a session -- both
// optional, and this server (stateless, no server-initiated messages) does
// neither. A spec-compliant client is supposed to treat "no support" as a
// clean 405, not an error -- but Express's *default* handler for an
// undeclared method on an undeclared route is a bare 404 HTML page, which
// reads as "nothing is here" rather than "this exists, that method isn't
// supported." Some MCP clients do an initial reachability probe before ever
// sending POST /initialize, and a 404 there can surface to the user as
// "Couldn't reach this MCP server" even though POST works perfectly fine.
router.get("/mcp/bridge", (_req, res): void => {
  res.status(405).json(rpcError(null, -32000, "This MCP server does not support server-initiated SSE streams (GET) -- use POST."));
});

router.delete("/mcp/bridge", (_req, res): void => {
  res.status(405).json(rpcError(null, -32000, "This MCP server is stateless and has no sessions to terminate (DELETE)."));
});

router.post("/mcp/bridge", async (req, res): Promise<void> => {
  if (VALID_BRIDGE_SECRETS.length === 0) {
    res.status(500).json(rpcError(null, -32000, "No bridge secret configured on server"));
    return;
  }

  const authHeader = req.headers.authorization ?? "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
  if (!VALID_BRIDGE_SECRETS.includes(token)) {
    res.status(401).json(rpcError(null, -32001, "Unauthorized"));
    return;
  }

  const body = req.body as JsonRpcRequest;
  const { id, method, params } = body ?? {};

  try {
    if (method === "initialize") {
      // Echo back whatever protocolVersion the client asked for rather than
      // pinning one: this server has no version-specific behavior, so any
      // requested date-string is fine, and pinning one (the previous value,
      // "2024-11-05", predates the Streamable HTTP transport this route
      // actually implements -- introduced in 2025-03-26) only risks a strict
      // client rejecting the mismatch. DEFAULT_PROTOCOL_VERSION covers
      // clients that omit the field on initialize.
      const requestedVersion = params?.protocolVersion;
      res.json(
        rpcResult(id, {
          protocolVersion: typeof requestedVersion === "string" ? requestedVersion : DEFAULT_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: "ai-counselor-memory-bridge", version: "2.0.0" },
        }),
      );
      return;
    }

    if (method === "notifications/initialized") {
      // Notification -- no response body expected, per JSON-RPC spec.
      res.status(202).end();
      return;
    }

    if (method === "tools/list") {
      res.json(rpcResult(id, { tools: PHONE_TOOLS }));
      return;
    }

    if (method === "tools/call") {
      const toolName = params?.name as string | undefined;
      const toolArgs = params?.arguments as Record<string, unknown> | undefined;
      if (!toolName) {
        res.json(rpcError(id, -32602, "Missing tool name"));
        return;
      }
      const result = await handleToolCall(toolName, toolArgs);
      res.json(rpcResult(id, result));
      return;
    }

    res.json(rpcError(id, -32601, `Method not found: ${method}`));
  } catch (err) {
    res.status(500).json(rpcError(id, -32000, `Internal error: ${String(err)}`));
  }
});

export default router;

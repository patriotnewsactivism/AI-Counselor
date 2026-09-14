import { desc, eq } from "drizzle-orm";
import { db, memoriesTable, profilesTable, conversationsTable, messagesTable } from "@workspace/db";
import {
  getProfileByAccessCode,
  createProfileForAccessCode,
  PHONE_ACCESS_CODE_PATTERN,
  isPhoneBridgeLockedOut,
  recordFailedPhoneBridgeAttempt,
  clearFailedPhoneBridgeAttempts,
} from "./phoneAccess";
import { findOwnedConversation } from "../routes/conversations/shared";
import { generateImage } from "./xaiImage";
import { sendEmail } from "./resendEmail";

/**
 * Shared implementation of the phone-line tool set. Both callers of these
 * tools — the MCP bridge (mcpBridge.ts, which serves x.ai's *hosted* Voice
 * Agent) and the self-hosted realtime agent (realtimeCompanion.ts, which
 * runs the xAI Realtime API directly) — execute exactly the same handlers,
 * so an account's phone behavior is identical no matter which path a call
 * comes through.
 *
 * Identity model (see phoneAccess.ts): a phone call has no Clerk session, so
 * the caller identifies their account with the 6-digit phone access code
 * their Settings page shows. verify_caller resolves (or self-registers) a
 * profile for it; every other tool requires a code that has already resolved
 * to a profile, with brute-force lockout for repeated unrecognized codes.
 *
 * Return shape: { text, isError } — plain strings, ready to hand to either
 * the MCP "text content" wrapper or the realtime model's function output.
 */

const ACCESS_CODE_PROPERTY = {
  access_code: {
    type: "string",
    description: "The caller's 6-digit phone access code, collected once at the start of the call and reused on every tool call for its duration.",
  },
} as const;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface PhoneToolDefinition {
  name: string;
  description: string;
  /** JSON Schema object for the tool's arguments. */
  inputSchema: Record<string, unknown>;
}

export const PHONE_TOOLS: PhoneToolDefinition[] = [
  {
    name: "verify_caller",
    description:
      "Identify which account this call belongs to, using the 6-digit phone access code the caller gives you. Call this FIRST, before anything else -- every other tool needs the account it identifies. Starts a new call record (like a conversation in the app) and returns its conversation_id, which you must include on every log_message call for the rest of this call. If the code doesn't match an existing account, the result will say code_status is unregistered -- do NOT create anything yet: confirm aloud with the caller that they really want a brand-new account created (tell them it will let this companion remember them across calls), then call verify_caller again with confirm_create_account: true. Only create an account after the caller explicitly confirms.",
    inputSchema: {
      type: "object",
      properties: {
        ...ACCESS_CODE_PROPERTY,
        confirm_create_account: {
          type: "boolean",
          description: "Set to true ONLY after the caller has explicitly confirmed they want a new account created for an unregistered code. Omit on the first call.",
        },
      },
      required: ["access_code"],
    },
  },
  {
    name: "set_caller_name",
    description:
      "Save the caller's name to their account. Call this once, right after verify_caller, whenever is_new_account was true or preferred_name came back empty -- ask warmly what they'd like to be called, then save their answer here.",
    inputSchema: {
      type: "object",
      properties: {
        ...ACCESS_CODE_PROPERTY,
        name: { type: "string", description: "The name the caller wants to be called." },
      },
      required: ["access_code", "name"],
    },
  },
  {
    name: "get_memories",
    description:
      "Fetch remembered facts about the account owner from past companion conversations -- names of people in their life, ongoing situations, preferences, goals, recurring concerns. Call this after verify_caller to personalize the conversation the way the text/voice app already does.",
    inputSchema: {
      type: "object",
      properties: ACCESS_CODE_PROPERTY,
      required: ["access_code"],
    },
  },
  {
    name: "save_memory",
    description:
      "Save a new durable, worth-remembering fact learned during this call, so future calls and the companion app both recall it. Only call for genuinely durable facts (names, ongoing situations, preferences, goals, recurring concerns) -- not small talk.",
    inputSchema: {
      type: "object",
      properties: {
        ...ACCESS_CODE_PROPERTY,
        fact: {
          type: "string",
          description: "A short, standalone factual statement worth remembering long-term.",
        },
      },
      required: ["access_code", "fact"],
    },
  },
  {
    name: "log_message",
    description:
      "Record one turn of this call's transcript, so the call shows up in the app's History alongside text and web-voice conversations. Call this after EVERY turn -- both what the caller said (role=user) and what you said back (role=assistant) -- using the conversation_id verify_caller gave you. If you know who's speaking (they introduced themselves, or you recognize the household voice by name from earlier in the call), pass speaker_name -- this is a self-reported name, not voice-biometric identification, so only set it when the caller has actually identified themselves.",
    inputSchema: {
      type: "object",
      properties: {
        ...ACCESS_CODE_PROPERTY,
        conversation_id: { type: "integer", description: "The conversation_id returned by verify_caller." },
        role: { type: "string", enum: ["user", "assistant"], description: "Who said this line." },
        content: { type: "string", description: "What was said." },
        speaker_name: {
          type: "string",
          description: "Self-reported name of the person speaking (role=user only), if known. Omit if unknown.",
        },
      },
      required: ["access_code", "conversation_id", "role", "content"],
    },
  },
  {
    name: "generate_image",
    description:
      "Generate an image from a text description and share it with the caller. If a conversation_id from verify_caller is available, pass it so the image also appears in the caller's chat history in the app.",
    inputSchema: {
      type: "object",
      properties: {
        ...ACCESS_CODE_PROPERTY,
        prompt: { type: "string", description: "A text description of the image to generate." },
        conversation_id: { type: "integer", description: "Optional -- the conversation_id from verify_caller, to also save this image into the app's chat history." },
      },
      required: ["access_code", "prompt"],
    },
  },
  {
    name: "send_email",
    description:
      "Email information, a link, or a summary to the caller. Ask for and confirm their email address back before sending.",
    inputSchema: {
      type: "object",
      properties: {
        ...ACCESS_CODE_PROPERTY,
        to: { type: "string", description: "The recipient's email address." },
        subject: { type: "string", description: "Email subject line." },
        body: { type: "string", description: "The email's plain-text content." },
      },
      required: ["access_code", "to", "body"],
    },
  },
  {
    name: "notify_don",
    description:
      "Immediately email Don about an important or urgent call so he can follow up personally -- for press/legal/court contacts, family, business/partnership inquiries, or anything the caller insists is urgent. This tool is account-independent (no access_code needed) -- it's for the front-desk receptionist agent, not the per-account companion.",
    inputSchema: {
      type: "object",
      properties: {
        caller_name: { type: "string", description: "The caller's name, if given." },
        callback_number: { type: "string", description: "A callback number, if given." },
        reason: { type: "string", description: "Why they're calling, in their own words." },
        urgency: { type: "string", description: "How urgent this seems (e.g. routine, high, emergency)." },
      },
      required: ["reason"],
    },
  },
];

/**
 * Converts the shared PhoneToolDefinition shape into the session.update
 * "function" tool shape the xAI Realtime API expects.
 */
export function toSessionFunctionTools(
  tools: PhoneToolDefinition[],
): { type: "function"; name: string; description: string; parameters: Record<string, unknown> }[] {
  return tools.map((t) => ({
    type: "function" as const,
    name: t.name,
    description: t.description,
    parameters: t.inputSchema,
  }));
}

export async function invokePhoneTool(
  name: string,
  args: Record<string, unknown>,
): Promise<{ text: string; isError: boolean }> {
  if (name === "notify_don") {
    const callerName = typeof args?.caller_name === "string" && args.caller_name.trim() ? args.caller_name.trim() : "Unknown caller";
    const callbackNumber = typeof args?.callback_number === "string" && args.callback_number.trim() ? args.callback_number.trim() : "Not provided";
    const reason = typeof args?.reason === "string" ? args.reason.trim() : "";
    const urgency = typeof args?.urgency === "string" && args.urgency.trim() ? args.urgency.trim() : "Unspecified";
    if (!reason) return { text: "No reason given -- nothing sent.", isError: true };
    const notifyTo = process.env.DON_ALERT_EMAIL;
    if (!notifyTo) return { text: "Alert email destination isn't configured yet -- tell the caller you've noted it and will follow up.", isError: true };
    try {
      await sendEmail(
        notifyTo,
        `Call alert: ${callerName} (${urgency})`,
        `Caller: ${callerName}\nCallback: ${callbackNumber}\nUrgency: ${urgency}\n\nReason:\n${reason}`,
      );
      return { text: "Don has been notified.", isError: false };
    } catch {
      return { text: "Couldn't send the alert right now -- tell the caller you've noted the message and will follow up.", isError: true };
    }
  }

  const accessCode = typeof args?.access_code === "string" ? args.access_code.trim() : "";
  if (!accessCode) {
    return {
      text: "No access_code provided. Ask the caller for their 6-digit phone access code and call verify_caller with it first.",
      isError: true,
    };
  }
  if (!PHONE_ACCESS_CODE_PATTERN.test(accessCode)) {
    return { text: "A phone access code is exactly 6 digits. Ask the caller to repeat theirs.", isError: true };
  }

  if (name === "verify_caller") {
    const confirmCreate = args?.confirm_create_account === true;
    const existing = await getProfileByAccessCode(accessCode);

    // Unregistered code: never create an account silently. The model must
    // confirm with the caller aloud first, then call again with
    // confirm_create_account: true (see the tool description).
    if (!existing && !confirmCreate) {
      return {
        text: JSON.stringify({
          code_status: "unregistered",
          is_new_account: false,
          message:
            "That access code doesn't match an existing account. Confirm with the caller aloud that they want to create a brand-new account (it lets you remember them across calls), then call verify_caller again with confirm_create_account: true. Never create an account without their confirmation.",
        }),
        isError: false,
      };
    }

    const profile = existing ?? (await createProfileForAccessCode(accessCode));
    const isNewAccount = !existing;

    const [conversation] = await db
      .insert(conversationsTable)
      .values({
        userId: profile.userId,
        title: `Phone call — ${new Date().toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}`,
      })
      .returning();

    return {
      text: JSON.stringify({
        conversation_id: conversation.id,
        is_new_account: isNewAccount,
        preferred_name: profile.preferredName,
        companion_name: profile.companionName,
        wait_for_keyword: profile.wakeWordEnabled,
        keyword: profile.wakeWord,
      }),
      isError: false,
    };
  }

  // Every other tool needs a code that's already resolved to a real
  // account. Unlike verify_caller (which self-registers an unclaimed code
  // rather than ever failing), a not-found code here means the model
  // skipped verify_caller or is holding a stale/malformed code -- worth
  // rate-limiting, since it's the one path where repeated guesses could
  // probe for existing accounts.
  if (isPhoneBridgeLockedOut()) {
    return { text: "Too many unrecognized codes recently -- try again later.", isError: true };
  }
  const profile = await getProfileByAccessCode(accessCode);
  if (!profile) {
    recordFailedPhoneBridgeAttempt();
    return { text: "That code isn't verified yet -- call verify_caller with it first.", isError: true };
  }
  clearFailedPhoneBridgeAttempts();

  if (name === "set_caller_name") {
    const callerName = typeof args?.name === "string" ? args.name.trim() : "";
    if (!callerName) return { text: "No name provided, nothing saved.", isError: true };
    await db.update(profilesTable).set({ preferredName: callerName }).where(eq(profilesTable.userId, profile.userId));
    return { text: `Saved -- I'll call you ${callerName}.`, isError: false };
  }

  if (name === "get_memories") {
    const memories = await db
      .select()
      .from(memoriesTable)
      .where(eq(memoriesTable.userId, profile.userId))
      .orderBy(desc(memoriesTable.createdAt));
    const text = memories.length === 0 ? "No remembered facts yet." : memories.map((m) => `- ${m.content}`).join("\n");
    return { text, isError: false };
  }

  if (name === "save_memory") {
    const fact = typeof args?.fact === "string" ? args.fact.trim() : "";
    if (!fact) return { text: "No fact provided, nothing saved.", isError: true };
    await db.insert(memoriesTable).values({ userId: profile.userId, content: fact });
    return { text: "Saved.", isError: false };
  }

  if (name === "log_message") {
    const conversationId = typeof args?.conversation_id === "number" ? args.conversation_id : null;
    const role = args?.role === "user" || args?.role === "assistant" ? args.role : null;
    const content = typeof args?.content === "string" ? args.content.trim() : "";
    const speakerName = typeof args?.speaker_name === "string" && args.speaker_name.trim() ? args.speaker_name.trim() : null;

    if (!conversationId || !role || !content) {
      return { text: "Missing conversation_id, role, or content -- nothing logged.", isError: true };
    }

    const conversation = await findOwnedConversation(conversationId, profile.userId);
    if (!conversation) {
      return { text: "That conversation_id doesn't belong to this account -- call verify_caller again to get a fresh one.", isError: true };
    }

    await db.insert(messagesTable).values({
      conversationId,
      role,
      content,
      speakerName: role === "user" ? speakerName : null,
    });
    return { text: "Logged.", isError: false };
  }

  if (name === "generate_image") {
    const conversationId = typeof args?.conversation_id === "number" ? args.conversation_id : null;
    const prompt = typeof args?.prompt === "string" ? args.prompt.trim() : "";
    if (!prompt) return { text: "No prompt provided -- nothing generated.", isError: true };
    try {
      const imageUrl = await generateImage(prompt);
      if (conversationId) {
        const conversation = await findOwnedConversation(conversationId, profile.userId);
        if (conversation) {
          await db.insert(messagesTable).values({
            conversationId,
            role: "assistant",
            content: `Here's what I imagined for "${prompt}":`,
            imageUrl,
          });
        }
      }
      return { text: `Image generated: ${imageUrl}`, isError: false };
    } catch {
      return { text: "I couldn't generate that image right now -- try again in a moment.", isError: true };
    }
  }

  if (name === "send_email") {
    const to = typeof args?.to === "string" ? args.to.trim() : "";
    const subject = typeof args?.subject === "string" && args.subject.trim() ? args.subject.trim() : "Message from your companion";
    const emailBody = typeof args?.body === "string" ? args.body.trim() : "";
    if (!EMAIL_RE.test(to)) return { text: "That doesn't look like a valid email address -- ask the caller to repeat it.", isError: true };
    if (!emailBody) return { text: "No content provided -- nothing sent.", isError: true };
    try {
      await sendEmail(to, subject, emailBody);
      return { text: `Sent to ${to}.`, isError: false };
    } catch {
      return { text: "I couldn't send that email right now -- try again in a moment.", isError: true };
    }
  }

  return { text: `Unknown tool: ${name}`, isError: true };
}
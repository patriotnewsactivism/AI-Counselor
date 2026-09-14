import { desc, eq } from "drizzle-orm";
import {
  db,
  messagesTable,
  memoriesTable,
  type Message,
  type Profile,
} from "@workspace/db";
import { generateCompanionReply, generateCompanionReplyPipelined, extractMemories, type ChatTurn } from "@workspace/gemini";
import { logger } from "./logger";

const HISTORY_LIMIT = 20;

/**
 * Runs one full turn of the companion conversation: saves the user's
 * message, generates a reply grounded in profile + remembered facts +
 * recent history, saves the reply, then kicks off best-effort memory
 * extraction in the background (never blocks or fails the reply).
 */
export async function runCompanionExchange(params: {
  conversationId: number;
  profile: Profile;
  userContent: string;
  audioMimeType?: string;
  /** Voice-identified speaker name — null means account owner / unknown */
  speakerName?: string | null;
}): Promise<{ userMessage: Message; assistantMessage: Message }> {
  const { conversationId, profile, userContent } = params;

  const priorMessages = await db
    .select()
    .from(messagesTable)
    .where(eq(messagesTable.conversationId, conversationId))
    .orderBy(desc(messagesTable.createdAt))
    .limit(HISTORY_LIMIT);

  const history: ChatTurn[] = priorMessages
    .reverse()
    .map((m) => ({ role: m.role, content: m.content }));

  const existingMemories = await db
    .select()
    .from(memoriesTable)
    .where(eq(memoriesTable.userId, profile.userId));

  // Generate BEFORE persisting. The user's turn used to be written first, so
  // any LLM failure left an orphaned user message with no reply — which then
  // fed back into `history` on the next turn and skewed later replies. The
  // reply doesn't need the row to exist (userContent is passed separately),
  // so on failure this now throws having written nothing, and a retry is clean.
  const replyText = await generateCompanionReply({
    companionName: profile.companionName,
    preferredName: profile.preferredName,
    memories: existingMemories.map((m) => m.content),
    history,
    userMessage: userContent,
    speakerName: params.speakerName ?? null,
  });

  const [userMessage] = await db
    .insert(messagesTable)
    .values({
      conversationId,
      role: "user",
      content: userContent,
      audioMimeType: params.audioMimeType,
      speakerName: params.speakerName ?? null,
    })
    .returning();

  const [assistantMessage] = await db
    .insert(messagesTable)
    .values({ conversationId, role: "assistant", content: replyText })
    .returning();

  extractMemories({
    userMessage: userContent,
    assistantReply: replyText,
    existingMemories: existingMemories.map((m) => m.content),
  })
    .then(async (facts) => {
      if (facts.length === 0) return;
      await db
        .insert(memoriesTable)
        .values(facts.map((content) => ({ userId: profile.userId, content })));
    })
    .catch((err) => {
      logger.warn({ err }, "Memory extraction failed, continuing without it");
    });

  return { userMessage, assistantMessage };
}

/**
 * Pipelined variant of runCompanionExchange: streams the LLM reply and
 * calls onSentence(text) as each sentence is generated, so the caller (the
 * voice-messages route) can kick off TTS synthesis on early sentences while
 * later ones are still generating — cutting total turn latency instead of
 * doing "generate full text, then synthesize full audio" strictly in series.
 */
export async function runCompanionExchangePipelined(
  params: {
    conversationId: number;
    profile: Profile;
    userContent: string;
    audioMimeType?: string;
    speakerName?: string | null;
  },
  onSentence: (sentence: string) => void,
): Promise<{ userMessage: Message; assistantMessage: Message }> {
  const { conversationId, profile, userContent } = params;

  const priorMessages = await db
    .select()
    .from(messagesTable)
    .where(eq(messagesTable.conversationId, conversationId))
    .orderBy(desc(messagesTable.createdAt))
    .limit(HISTORY_LIMIT);

  const history: ChatTurn[] = priorMessages
    .reverse()
    .map((m) => ({ role: m.role, content: m.content }));

  const existingMemories = await db
    .select()
    .from(memoriesTable)
    .where(eq(memoriesTable.userId, profile.userId));

  // Same ordering fix as runCompanionExchange: nothing is persisted until the
  // reply actually generates, so a failed turn leaves no orphaned user row.
  const replyText = await generateCompanionReplyPipelined(
    {
      companionName: profile.companionName,
      preferredName: profile.preferredName,
      memories: existingMemories.map((m) => m.content),
      history,
      userMessage: userContent,
      speakerName: params.speakerName ?? null,
    },
    onSentence,
  );

  const [userMessage] = await db
    .insert(messagesTable)
    .values({
      conversationId,
      role: "user",
      content: userContent,
      audioMimeType: params.audioMimeType,
      speakerName: params.speakerName ?? null,
    })
    .returning();

  const [assistantMessage] = await db
    .insert(messagesTable)
    .values({ conversationId, role: "assistant", content: replyText })
    .returning();

  extractMemories({
    userMessage: userContent,
    assistantReply: replyText,
    existingMemories: existingMemories.map((m) => m.content),
  })
    .then(async (facts) => {
      if (facts.length === 0) return;
      await db
        .insert(memoriesTable)
        .values(facts.map((content) => ({ userId: profile.userId, content })));
    })
    .catch((err) => {
      logger.warn({ err }, "Memory extraction failed, continuing without it");
    });

  return { userMessage, assistantMessage };
}

/**
 * Persist a voice-agent turn that was already generated by xAI Realtime
 * (not by our LLM fallback chain). Writes the user + assistant rows, then
 * kicks off the same fire-and-forget memory extraction the text path uses
 * so web voice, phone MCP, and typed chat all land in `memories`.
 *
 * Either side may be empty (barge-in, cancelled response) — we skip blank
 * rows so History doesn't fill with silence.
 */
export async function persistRealtimeVoiceTurn(params: {
  conversationId: number;
  userId: string;
  userContent: string;
  assistantContent: string;
  speakerName?: string | null;
}): Promise<void> {
  const userContent = params.userContent.trim();
  const assistantContent = params.assistantContent.trim();
  if (!userContent && !assistantContent) return;

  if (userContent) {
    await db.insert(messagesTable).values({
      conversationId: params.conversationId,
      role: "user",
      content: userContent,
      audioMimeType: "audio/pcm",
      speakerName: params.speakerName ?? null,
    });
  }

  if (assistantContent) {
    await db.insert(messagesTable).values({
      conversationId: params.conversationId,
      role: "assistant",
      content: assistantContent,
    });
  }

  if (!userContent || !assistantContent) return;

  const existingMemories = await db
    .select()
    .from(memoriesTable)
    .where(eq(memoriesTable.userId, params.userId));

  extractMemories({
    userMessage: userContent,
    assistantReply: assistantContent,
    existingMemories: existingMemories.map((m) => m.content),
  })
    .then(async (facts) => {
      if (facts.length === 0) return;
      await db
        .insert(memoriesTable)
        .values(facts.map((content) => ({ userId: params.userId, content })));
    })
    .catch((err) => {
      logger.warn({ err }, "Memory extraction failed, continuing without it");
    });
}

export async function saveMemoryFact(userId: string, fact: string): Promise<void> {
  const content = fact.trim();
  if (!content) return;
  await db.insert(memoriesTable).values({ userId, content });
}

export async function listMemoryFacts(userId: string): Promise<string[]> {
  const rows = await db
    .select({ content: memoriesTable.content })
    .from(memoriesTable)
    .where(eq(memoriesTable.userId, userId));
  return rows.map((r) => r.content);
}

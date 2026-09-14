// Interactive demo of the self-hosted phone-companion agent: connects an xAI
// Realtime session wired to Postgres (access codes, memories, messages) and
// lets you type the caller's side of the conversation.
//
// Usage:
//   pnpm --filter @workspace/api-server exec tsx src/realtimeDemo.ts [accessCode] [firstMessage]
//
// Environment: XAI_API_KEY and DATABASE_URL must be set.
//
// Example:   pnpm --filter @workspace/api-server exec tsx src/realtimeDemo.ts 123456 "Hi! My code is 123456."
// With an unknown code the agent confirms aloud before creating a new
// account (verify_caller's confirm_create_account gate). Every turn is
// persisted to messages, and durable facts can be saved with save_memory.
// Type lines at the prompt to keep the conversation going; Ctrl+C to hang up.

import * as readline from "node:readline";
import { createRealtimeCompanionSession } from "./lib/realtimeCompanion";

const accessCode = process.argv[2] ?? "123456";
const firstMessage = process.argv[3] ?? `Hi there! My phone access code is ${accessCode}.`;
const e2e = process.argv.includes("--e2e");

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

let audioBytes = 0;

function hangUp(): void {
  console.log(`\n[demo] hanging up (${audioBytes} audio bytes received)`);
  session.close();
}

const { session, state } = createRealtimeCompanionSession({
  onAudioDelta: (base64Pcm) => {
    audioBytes += Buffer.from(base64Pcm, "base64").length; // counted, not played, in this text demo
  },
  onAssistantTranscriptDelta: (delta) => process.stdout.write(delta),
  onAssistantTurnComplete: (text, cancelled) => {
    console.log(`\n[realtime] companion turn complete (${cancelled ? "cancelled" : "done"})`);
    if (e2e && !cancelled && text) {
      console.log(`[e2e] companion said: ${text.slice(0, 200)}`);
    }
  },
  onRawEvent: (event) => {
    if (event.type === "error") console.log(`[realtime] ERROR EVENT: ${JSON.stringify(event).slice(0, 400)}`);
  },
  onError: (err) => console.error(`[realtime] error: ${err.message}`),
  onClose: () => {
    console.log("\n[realtime] connection closed");
    rl.close();
    process.exit(0);
  },
  onReady: () => {
    console.log(`Caller: ${firstMessage}`);
    session.sendUserText(firstMessage);

    if (e2e) {
      // Scripted second turn: the agent should have asked whether to create
      // a new account — this confirms it (the server-side gate decides).
      setTimeout(() => {
        const confirm = "Yes, please create the account for this code.";
        console.log(`Caller: ${confirm}`);
        session.sendUserText(confirm);
      }, 12000);
      setTimeout(hangUp, 28000);
      return;
    }

    rl.on("line", (line) => {
      if (!line.trim()) return;
      console.log(`\nCaller: ${line}`);
      session.sendUserText(line);
    });
  },
});

session.connect();

const timer = setInterval(() => {
  if (state.conversationId !== null) {
    console.log(
      `[demo] persisted state: userId=${state.profile?.userId ?? "(unknown)"} conversationId=${state.conversationId}`,
    );
    clearInterval(timer);
  }
}, 2000);

process.on("SIGINT", () => hangUp());
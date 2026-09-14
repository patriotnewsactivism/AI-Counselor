import app from "./app";
import { logger } from "./lib/logger";
import { handleVoiceStreamUpgrade } from "./routes/conversations/voiceStream";
import { handlePhoneStreamUpgrade } from "./routes/realtimePhone";

const rawPort = process.env["PORT"];

if (!rawPort) {
  throw new Error(
    "PORT environment variable is required but was not provided.",
  );
}

const port = Number(rawPort);

if (Number.isNaN(port) || port <= 0) {
  throw new Error(`Invalid PORT value: "${rawPort}"`);
}

const server = app.listen(port, (err) => {
  if (err) {
    logger.error({ err }, "Error listening on port");
    process.exit(1);
  }

  logger.info({ port }, "Server listening");
});

// Speech-to-speech voice pipeline (xAI Realtime / hosted Voice Agent) rides
// the same HTTP server via a raw WebSocket upgrade -- kept separate from
// Express routing since it's a persistent duplex connection, not a
// request/response route.
server.on("upgrade", handleVoiceStreamUpgrade);

// Twilio Media Streams (the production phone line) rides the same server:
// Twilio's <Stream> opens /realtime/phone and streams G.711 μ-law audio to
// the xAI realtime companion session (see routes/realtimePhone.ts).
server.on("upgrade", handlePhoneStreamUpgrade);

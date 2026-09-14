import { Router, type IRouter } from "express";
import { requireAuth } from "../middlewares/requireAuth";
import {
  assignNumberToTexmlApp,
  ensureTexmlApplication,
  listPhoneNumbers,
  normalizeE164,
  telnyxConfigured,
} from "@workspace/telnyx";
import { logger } from "../lib/logger";

const router: IRouter = Router();

function texmlWebhookUrl(): string | null {
  const base = process.env.PUBLIC_BASE_URL?.replace(/\/$/, "");
  if (!base) return null;
  return `${base}/api/phone/texml`;
}

function envNumber(name: "TELNYX_ANNA_NUMBER" | "TELNYX_DESK_NUMBER"): string | null {
  const raw = process.env[name]?.trim();
  return raw ? normalizeE164(raw) : null;
}

router.get("/phone/lines", requireAuth, async (_req, res): Promise<void> => {
  const webhookUrl = texmlWebhookUrl();
  let owned: Array<{
    id: string;
    phoneNumber: string;
    line: "anna" | "desk" | null;
  }> = [];

  if (telnyxConfigured()) {
    try {
      const numbers = await listPhoneNumbers();
      owned = numbers.map((n) => ({
        id: n.id,
        phoneNumber: n.phoneNumber,
        line: n.customerReference === "desk" || n.customerReference === "anna" ? n.customerReference : null,
      }));
    } catch (err) {
      logger.warn({ err }, "Failed to list Telnyx numbers");
    }
  }

  res.json({
    annaNumber: envNumber("TELNYX_ANNA_NUMBER"),
    deskNumber: envNumber("TELNYX_DESK_NUMBER"),
    webhookUrl,
    telnyxConfigured: telnyxConfigured(),
    ownedNumbers: owned,
  });
});

router.post("/phone/lines/assign", requireAuth, async (req, res): Promise<void> => {
  if (!telnyxConfigured()) {
    res.status(400).json({ error: "TELNYX_API_KEY is not configured on the API server." });
    return;
  }
  const webhookUrl = texmlWebhookUrl();
  if (!webhookUrl) {
    res.status(400).json({ error: "PUBLIC_BASE_URL is not configured." });
    return;
  }

  const phoneNumberId = typeof req.body?.phoneNumberId === "string" ? req.body.phoneNumberId : "";
  const line = req.body?.line === "desk" ? "desk" : req.body?.line === "anna" ? "anna" : null;
  if (!phoneNumberId || !line) {
    res.status(400).json({ error: "phoneNumberId and line (anna|desk) are required." });
    return;
  }

  try {
    const connectionId = await ensureTexmlApplication(webhookUrl);
    await assignNumberToTexmlApp(phoneNumberId, connectionId, line);
    res.json({ ok: true, line, connectionId, webhookUrl });
  } catch (err) {
    logger.warn({ err }, "Failed to assign Telnyx number");
    res.status(502).json({ error: err instanceof Error ? err.message : "Telnyx assign failed" });
  }
});

export default router;

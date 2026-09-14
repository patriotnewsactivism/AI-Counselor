/**
 * Thin Telnyx Voice / Numbers wrapper. No official SDK — REST via fetch so
 * api-server stays free of extra lockfile churn. Used to list numbers, attach
 * them to our TeXML app, and turn OFF call forwarding (forwarding is what
 * rings the owner's cell after a verify).
 */

const TELNYX_API = "https://api.telnyx.com/v2";

export function telnyxConfigured(): boolean {
  return Boolean(process.env.TELNYX_API_KEY);
}

function apiKey(): string {
  const key = process.env.TELNYX_API_KEY;
  if (!key) throw new Error("TELNYX_API_KEY is not set");
  return key;
}

async function telnyxFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(`${TELNYX_API}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${apiKey()}`,
      "Content-Type": "application/json",
      Accept: "application/json",
      ...(init.headers ?? {}),
    },
  });
  const text = await response.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  if (!response.ok) {
    const message =
      json && typeof json === "object" && "errors" in json
        ? JSON.stringify((json as { errors: unknown }).errors)
        : text.slice(0, 300);
    throw new Error(`Telnyx ${response.status} ${path}: ${message}`);
  }
  return json as T;
}

export function normalizeE164(value: string): string {
  const digits = value.replace(/\D/g, "");
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  if (value.trim().startsWith("+")) return `+${digits}`;
  return digits ? `+${digits}` : "";
}

export interface TelnyxNumber {
  id: string;
  phoneNumber: string;
  connectionId: string | null;
  /** "anna" | "desk" when we assigned the number; otherwise whatever Telnyx stored. */
  customerReference: string | null;
}

interface PhoneNumbersList {
  data?: Array<{
    id?: string;
    phone_number?: string;
    connection_id?: string | null;
    customer_reference?: string | null;
  }>;
}

export async function listPhoneNumbers(): Promise<TelnyxNumber[]> {
  const body = await telnyxFetch<PhoneNumbersList>("/phone_numbers?page[size]=100");
  return (body.data ?? [])
    .filter((row) => row.id && row.phone_number)
    .map((row) => ({
      id: row.id!,
      phoneNumber: row.phone_number!,
      connectionId: row.connection_id ?? null,
      customerReference: row.customer_reference ?? null,
    }));
}

interface TexmlAppList {
  data?: Array<{ id?: string; friendly_name?: string; voice_url?: string }>;
}

interface TexmlAppOne {
  data?: { id?: string };
}

const APP_NAME = "ai-counselor-anna";

const APP_SETTINGS = {
  voice_method: "POST" as const,
  first_command_timeout: false,
  first_command_timeout_secs: 30,
  active: true,
};

export async function ensureTexmlApplication(voiceUrl: string): Promise<string> {
  const existingId = process.env.TELNYX_TEXML_APP_ID?.trim();
  if (existingId) {
    try {
      await telnyxFetch(`/texml_applications/${existingId}`, {
        method: "PATCH",
        body: JSON.stringify({ voice_url: voiceUrl, ...APP_SETTINGS }),
      });
      return existingId;
    } catch {
      /* stale id — find or create below */
    }
  }

  const listed = await telnyxFetch<TexmlAppList>("/texml_applications?page[size]=50");
  const match = (listed.data ?? []).find((app) => app.friendly_name === APP_NAME);
  if (match?.id) {
    await telnyxFetch(`/texml_applications/${match.id}`, {
      method: "PATCH",
      body: JSON.stringify({ voice_url: voiceUrl, ...APP_SETTINGS }),
    });
    return match.id;
  }

  const created = await telnyxFetch<TexmlAppOne>("/texml_applications", {
    method: "POST",
    body: JSON.stringify({
      friendly_name: APP_NAME,
      voice_url: voiceUrl,
      ...APP_SETTINGS,
    }),
  });
  if (!created.data?.id) throw new Error("Telnyx did not return a TeXML application id");
  return created.data.id;
}

export async function assignNumberToTexmlApp(
  phoneNumberId: string,
  connectionId: string,
  line: "anna" | "desk",
): Promise<void> {
  await telnyxFetch(`/phone_numbers/${phoneNumberId}`, {
    method: "PATCH",
    body: JSON.stringify({ connection_id: connectionId, customer_reference: line }),
  });
  // Forwarding is the usual reason "verify then my cell rings": the Telnyx
  // DID is set to always-forward to the owner's personal number.
  await telnyxFetch(`/phone_numbers/${phoneNumberId}/voice`, {
    method: "PATCH",
    body: JSON.stringify({
      call_forwarding: { call_forwarding_enabled: false },
    }),
  });
}

export async function disableCallForwarding(phoneNumberId: string): Promise<void> {
  await telnyxFetch(`/phone_numbers/${phoneNumberId}/voice`, {
    method: "PATCH",
    body: JSON.stringify({
      call_forwarding: { call_forwarding_enabled: false },
    }),
  });
}

/** Best-effort: stop forwarding on a DID so a dropped stream can't ring the owner's cell. */
export async function disableForwardingForNumber(e164: string): Promise<void> {
  const want = normalizeE164(e164);
  if (!want || !telnyxConfigured()) return;
  const numbers = await listPhoneNumbers();
  const match = numbers.find((n) => normalizeE164(n.phoneNumber) === want);
  if (!match) return;
  await disableCallForwarding(match.id);
}

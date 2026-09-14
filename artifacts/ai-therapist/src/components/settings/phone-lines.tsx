import { useCallback, useEffect, useState } from "react";
import { useAuth } from "@clerk/react";
import { Phone, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";

type Line = "anna" | "desk";

interface OwnedNumber {
  id: string;
  phoneNumber: string;
  line: Line | null;
}

interface PhoneLinesResponse {
  annaNumber: string | null;
  deskNumber: string | null;
  webhookUrl: string | null;
  telnyxConfigured: boolean;
  ownedNumbers: OwnedNumber[];
}

function formatNumber(value: string | null): string {
  if (!value) return "Not set";
  return value;
}

export function PhoneLinesSection() {
  const { getToken } = useAuth();
  const { toast } = useToast();
  const [data, setData] = useState<PhoneLinesResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [assigning, setAssigning] = useState<string | null>(null);

  const apiRoot = (import.meta.env.VITE_API_URL || "").replace(/\/$/, "");

  const refresh = useCallback(async () => {
    try {
      const token = await getToken();
      const res = await fetch(`${apiRoot}/api/phone/lines`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!res.ok) throw new Error(String(res.status));
      setData(await res.json() as PhoneLinesResponse);
    } catch {
      setData(null);
    } finally {
      setLoading(false);
    }
  }, [apiRoot, getToken]);

  useEffect(() => { void refresh(); }, [refresh]);

  const assign = async (phoneNumberId: string, line: Line) => {
    setAssigning(`${phoneNumberId}:${line}`);
    try {
      const token = await getToken();
      const res = await fetch(`${apiRoot}/api/phone/lines/assign`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ phoneNumberId, line }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({})) as { error?: string };
        throw new Error(body.error || `Assign failed (${res.status})`);
      }
      toast({ title: line === "anna" ? "Number assigned to Anna" : "Number assigned to the front desk" });
      await refresh();
    } catch (err) {
      toast({
        title: "Couldn't assign that number",
        description: err instanceof Error ? err.message : "Try again.",
        variant: "destructive",
      });
    } finally {
      setAssigning(null);
    }
  };

  return (
    <section className="pt-8 border-t border-border mt-4">
      <div className="flex items-center justify-between mb-4">
        <div>
          <h2 className="font-serif text-xl text-foreground">Phone lines</h2>
          <p className="text-xs text-muted-foreground mt-1 max-w-[90%] leading-relaxed">
            Call these Telnyx numbers — not the old Grok Voice Agent number. A new DID must be assigned below or Telnyx will play “the call cannot be completed.” Anna listens until your sign-off word. The front desk takes a message.
          </p>
        </div>
      </div>

      <div className="bg-card border border-border rounded-2xl p-5 shadow-sm space-y-4">
        {loading ? (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" /> Loading lines…
          </div>
        ) : (
          <>
            <div className="flex items-start gap-3">
              <Phone className="h-5 w-5 text-primary shrink-0 mt-0.5" />
              <div className="space-y-1">
                <p className="text-sm font-medium text-foreground">Anna</p>
                <p className="text-sm text-foreground font-mono">{formatNumber(data?.annaNumber ?? null)}</p>
                <p className="text-xs text-muted-foreground">Companion. Say your 6-digit code, then talk; she waits for your sign-off word.</p>
              </div>
            </div>
            <div className="flex items-start gap-3">
              <Phone className="h-5 w-5 text-muted-foreground shrink-0 mt-0.5" />
              <div className="space-y-1">
                <p className="text-sm font-medium text-foreground">Front desk</p>
                <p className="text-sm text-foreground font-mono">{formatNumber(data?.deskNumber ?? null)}</p>
                <p className="text-xs text-muted-foreground">Takes a message. Does not verify an account and does not place a call.</p>
              </div>
            </div>
            {data?.webhookUrl && (
              <p className="text-xs text-muted-foreground break-all">
                Telnyx TeXML webhook: <span className="font-mono">{data.webhookUrl}</span>
              </p>
            )}
            {data?.telnyxConfigured && data.ownedNumbers.length > 0 && (
              <div className="space-y-2 pt-2 border-t border-border">
                <p className="text-xs font-medium text-foreground">Your Telnyx numbers</p>
                {data.ownedNumbers.map((n) => (
                  <div key={n.id} className="flex flex-wrap items-center gap-2 justify-between">
                    <div>
                      <span className="font-mono text-sm">{n.phoneNumber}</span>
                      {n.line && (
                        <span className="ml-2 text-xs text-muted-foreground">({n.line})</span>
                      )}
                    </div>
                    <div className="flex gap-2">
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={assigning !== null}
                        onClick={() => void assign(n.id, "anna")}
                      >
                        {assigning === `${n.id}:anna` && <Loader2 className="h-3 w-3 animate-spin mr-1" />}
                        Use for Anna
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={assigning !== null}
                        onClick={() => void assign(n.id, "desk")}
                      >
                        {assigning === `${n.id}:desk` && <Loader2 className="h-3 w-3 animate-spin mr-1" />}
                        Use for desk
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </section>
  );
}

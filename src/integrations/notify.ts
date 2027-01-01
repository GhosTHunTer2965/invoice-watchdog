import type { AuditResult } from "../types.ts";

export interface WebhookPayloadResult {
  sent: boolean;
  provider: "slack" | "discord" | "generic" | "preview";
  urgentCount: number;
  messageText: string;
  responseStatus?: number;
  error?: string;
}

export function formatAlertDigest(audit: AuditResult, agencyName: string): {
  urgentCount: number;
  messageText: string;
} {
  const urgent = audit.findings.filter(
    (f) => f.severity === "critical" || f.severity === "high",
  );
  const lines = [
    `*Invoice Watchdog — ${agencyName}* (${audit.asOfDate})`,
    `Scanned ${audit.documentsScanned} doc(s) · ${audit.findings.length} finding(s) · Est. exposure: *$${audit.totalEstimatedLeakUsd.toFixed(2)}*`,
    "",
  ];

  if (urgent.length === 0) {
    lines.push("All clear — no critical or high-severity billing leaks detected.");
  } else {
    for (const f of urgent.slice(0, 8)) {
      const amt = f.estimatedImpactUsd > 0 ? ` ($${f.estimatedImpactUsd.toFixed(2)})` : "";
      const due = f.deadlineDate ? ` · Due ${f.deadlineDate}` : "";
      lines.push(`• [${f.severity.toUpperCase()}] ${f.title}${amt}${due}`);
    }
    if (urgent.length > 8) {
      lines.push(`...and ${urgent.length - 8} more urgent item(s) awaiting review.`);
    }
  }

  return { urgentCount: urgent.length, messageText: lines.join("\n") };
}

export async function sendWebhookAlert(
  audit: AuditResult,
  agencyName: string,
  webhookUrl = process.env.WEBHOOK_URL,
): Promise<WebhookPayloadResult> {
  const { urgentCount, messageText } = formatAlertDigest(audit, agencyName);

  if (!webhookUrl) {
    return {
      sent: false,
      provider: "preview",
      urgentCount,
      messageText,
    };
  }

  const isDiscord = /discord(?:app)?\.com\/api\/webhooks/i.test(webhookUrl);
  const isSlack = /hooks\.slack\.com/i.test(webhookUrl);
  const provider = isDiscord ? "discord" : isSlack ? "slack" : "generic";

  const body = isDiscord
    ? { content: messageText.replace(/\*/g, "**") }
    : isSlack
      ? { text: messageText }
      : {
          source: "invoice-watchdog",
          agencyName,
          asOfDate: audit.asOfDate,
          urgentCount,
          totalEstimatedLeakUsd: audit.totalEstimatedLeakUsd,
          text: messageText,
        };

  try {
    const res = await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const errText = await res.text();
      return {
        sent: false,
        provider,
        urgentCount,
        messageText,
        responseStatus: res.status,
        error: errText.slice(0, 200),
      };
    }
    return {
      sent: true,
      provider,
      urgentCount,
      messageText,
      responseStatus: res.status,
    };
  } catch (err) {
    return {
      sent: false,
      provider,
      urgentCount,
      messageText,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

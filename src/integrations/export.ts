import type {
  AnomalyFinding,
  EmailDraft,
  HistoryInvoiceRecord,
  ReviewState,
} from "../types.ts";

function csvCell(v: unknown): string {
  const s = String(v ?? "");
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function findingsToCsv(findings: AnomalyFinding[], reviews: ReviewState): string {
  const headers = [
    "Finding ID",
    "Review Status",
    "Severity",
    "Type",
    "Vendor",
    "Document Number",
    "Source File",
    "Currency",
    "Est. Impact (Native)",
    "Est. Impact (USD)",
    "Deadline Date",
    "Title",
    "Summary",
    "Recommended Action",
  ];

  const rows = findings.map((f) => [
    f.id,
    reviews.findings[f.id]?.status ?? "pending",
    f.severity,
    f.type,
    f.vendor,
    f.documentNumber,
    f.sourceFile,
    f.currency,
    f.estimatedImpactNative.toFixed(2),
    f.estimatedImpactUsd.toFixed(2),
    f.deadlineDate ?? "",
    f.title,
    f.summary,
    f.recommendedAction,
  ]);

  return [headers, ...rows].map((row) => row.map(csvCell).join(",")).join("\n") + "\n";
}

export function invoicesToCsv(invoices: HistoryInvoiceRecord[]): string {
  const headers = [
    "Document Number",
    "Vendor",
    "Type",
    "Issue Date",
    "Billing Period",
    "Currency",
    "Amount (Native)",
    "Amount (USD)",
    "Hourly Rate",
    "Source File",
  ];

  const rows = invoices.map((inv) => [
    inv.documentNumber,
    inv.vendor,
    inv.kind ?? "invoice",
    inv.issueDate,
    inv.billingPeriod ?? "",
    inv.currency,
    inv.amount.toFixed(2),
    (inv.amountUsd ?? inv.amount).toFixed(2),
    inv.hourlyRate !== undefined ? inv.hourlyRate.toFixed(2) : "",
    inv.sourceFile ?? "",
  ]);

  return [headers, ...rows].map((row) => row.map(csvCell).join(",")).join("\n") + "\n";
}

export function buildMailtoUrl(draft: Pick<EmailDraft, "to" | "subject" | "body">): string {
  const params = new URLSearchParams({
    subject: draft.subject,
    body: draft.body,
  });
  return `mailto:${encodeURIComponent(draft.to)}?${params.toString().replace(/\+/g, "%20")}`;
}

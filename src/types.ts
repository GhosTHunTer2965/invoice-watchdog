export type DocumentKind = "invoice" | "contract" | "credit_note";

export type AnomalySeverity = "low" | "medium" | "high" | "critical";

export type AnomalyType =
  | "duplicate_charge"
  | "price_increase"
  | "rate_overage"
  | "auto_renewal_deadline"
  | "overdue_invoice"
  | "due_soon"
  | "missing_po"
  | "unusual_amount"
  | "missing_tax_id"
  | "tax_mismatch"
  | "low_confidence";

export interface LineItem {
  description: string;
  quantity: number;
  unitPrice: number;
  total: number;
  unit?: string;
}

export interface ExtractedDocument {
  sourceFile: string;
  kind: DocumentKind;
  vendor: string;
  vendorEmail?: string;
  documentNumber: string;
  currency: string;
  amount: number;
  subtotal?: number;
  taxAmount?: number;
  taxId?: string;
  confidence?: number; // 0.0 to 1.0 extraction confidence
  issueDate: string; // YYYY-MM-DD
  dueDate?: string; // YYYY-MM-DD
  billingPeriod?: string; // e.g., "2026-12"
  poNumber?: string;
  autoRenew?: boolean;
  renewalDate?: string; // YYYY-MM-DD
  noticeDays?: number;
  hourlyRate?: number;
  lineItems: LineItem[];
  notes?: string;
}

export interface ContractRecord {
  vendor: string;
  vendorEmail: string;
  category: "saas" | "contractor" | "cloud" | "retainer";
  agreedMonthlyAmount?: number;
  agreedAnnualAmount?: number;
  agreedHourlyRate?: number;
  requiresPo: boolean;
  requiresTaxId?: boolean;
  expectedTaxRatePct?: number; // e.g. 18 for GST, 20 for VAT
  autoRenew: boolean;
  noticeDays?: number;
  renewalDate?: string;
  currency: string;
  notes?: string;
}

export interface VendorRule {
  vendor: string;
  ignorePriceIncreaseUnderPct?: number; // e.g. 15 ignores hikes below 15%
  ignoreMissingPo?: boolean;
  ignoreTaxChecks?: boolean;
  autoApproveUnderUsd?: number;
  note?: string;
  updatedAt: string;
}

export interface HistoryInvoiceRecord {
  documentNumber: string;
  vendor: string;
  amount: number;
  currency: string;
  amountUsd?: number;
  issueDate: string;
  billingPeriod?: string;
  hourlyRate?: number;
  kind?: DocumentKind;
  sourceFile?: string;
}

export interface MemoryStore {
  agencyName: string;
  contracts: ContractRecord[];
  invoices: HistoryInvoiceRecord[];
  rules: VendorRule[];
}

export interface AnomalyFinding {
  id: string;
  type: AnomalyType;
  severity: AnomalySeverity;
  vendor: string;
  documentNumber: string;
  sourceFile: string;
  title: string;
  summary: string;
  currency: string;
  estimatedImpactNative: number;
  estimatedImpactUsd: number;
  evidence: string;
  recommendedAction: string;
  deadlineDate?: string;
  confidence?: number;
}

export type ApprovalStatus = "pending_human_approval" | "approved" | "dismissed";

export interface EmailDraft {
  id: string;
  to: string;
  subject: string;
  body: string;
  relatedFindingIds: string[];
  vendor: string;
  documentNumber: string;
  status: ApprovalStatus;
}

export interface SkippedFile {
  filename: string;
  reason: string;
}

export interface FindingReview {
  status: "pending" | "approved" | "dismissed";
  note?: string;
  updatedAt: string;
}

export interface DraftReview {
  status: ApprovalStatus;
  to?: string;
  subject?: string;
  body?: string;
  updatedAt: string;
}

export interface ReviewState {
  findings: Record<string, FindingReview>;
  drafts: Record<string, DraftReview>;
}

export interface ToolTraceEntry {
  step: number;
  toolName: string;
  args: Record<string, unknown>;
  resultPreview: string;
}

export interface AuditResult {
  runAt: string;
  asOfDate: string;
  mode: "gemini" | "mock";
  model: string;
  documentsScanned: number;
  skippedFiles: SkippedFile[];
  extractedDocuments: ExtractedDocument[];
  findings: AnomalyFinding[];
  emailDrafts: EmailDraft[];
  totalEstimatedLeakUsd: number;
  toolTrace: ToolTraceEntry[];
  summaryNote: string;
}

// Conservative baseline FX rates to USD (override via env FX_RATES_JSON if needed)
const DEFAULT_FX_TO_USD: Record<string, number> = {
  USD: 1,
  EUR: 1.08,
  GBP: 1.27,
  CAD: 0.73,
  AUD: 0.66,
  AED: 0.2723,
  SGD: 0.75,
  INR: 0.0118,
  JPY: 0.0066,
};

export function getFxRates(): Record<string, number> {
  const custom = process.env.FX_RATES_JSON;
  if (!custom) return DEFAULT_FX_TO_USD;
  try {
    return { ...DEFAULT_FX_TO_USD, ...(JSON.parse(custom) as Record<string, number>) };
  } catch {
    return DEFAULT_FX_TO_USD;
  }
}

export function convertToUsd(amount: number, currency: string): number {
  const rates = getFxRates();
  const code = (currency || "USD").trim().toUpperCase();
  const rate = rates[code] ?? 1;
  return Math.round(amount * rate * 100) / 100;
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.trim().length > 0;
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function isIsoDate(v: unknown): v is string {
  return typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);
}

export function validateExtractedDocument(raw: unknown): {
  ok: true;
  value: ExtractedDocument;
} | {
  ok: false;
  errors: string[];
} {
  const errors: string[] = [];
  if (!raw || typeof raw !== "object") {
    return { ok: false, errors: ["Document must be an object"] };
  }

  const d = raw as Record<string, unknown>;
  if (!isNonEmptyString(d.sourceFile)) errors.push("sourceFile is required");
  if (d.kind !== "invoice" && d.kind !== "contract" && d.kind !== "credit_note") {
    errors.push("kind must be 'invoice', 'contract', or 'credit_note'");
  }
  if (!isNonEmptyString(d.vendor)) errors.push("vendor is required");
  if (!isNonEmptyString(d.documentNumber)) errors.push("documentNumber is required");
  if (!isNonEmptyString(d.currency)) errors.push("currency is required");
  if (!isFiniteNumber(d.amount)) {
    errors.push("amount must be a finite number");
  } else if (d.kind !== "credit_note" && d.amount < 0) {
    errors.push("amount must be non-negative for invoices and contracts (use kind='credit_note' for refunds)");
  }
  if (!isIsoDate(d.issueDate)) errors.push("issueDate must be YYYY-MM-DD");
  if (d.dueDate !== undefined && !isIsoDate(d.dueDate)) {
    errors.push("dueDate must be YYYY-MM-DD when provided");
  }
  if (d.renewalDate !== undefined && !isIsoDate(d.renewalDate)) {
    errors.push("renewalDate must be YYYY-MM-DD when provided");
  }
  if (d.noticeDays !== undefined && (!isFiniteNumber(d.noticeDays) || d.noticeDays < 0)) {
    errors.push("noticeDays must be a non-negative number when provided");
  }
  if (d.hourlyRate !== undefined && (!isFiniteNumber(d.hourlyRate) || d.hourlyRate < 0)) {
    errors.push("hourlyRate must be a non-negative number when provided");
  }
  if (d.confidence !== undefined && (!isFiniteNumber(d.confidence) || d.confidence < 0 || d.confidence > 1)) {
    errors.push("confidence must be between 0 and 1");
  }
  if (!Array.isArray(d.lineItems)) {
    errors.push("lineItems must be an array");
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const lineItems: LineItem[] = (d.lineItems as unknown[]).map((item) => {
    const row = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
    return {
      description: isNonEmptyString(row.description) ? row.description : "Line item",
      quantity: isFiniteNumber(row.quantity) ? row.quantity : 1,
      unitPrice: isFiniteNumber(row.unitPrice) ? row.unitPrice : 0,
      total: isFiniteNumber(row.total) ? row.total : 0,
      ...(isNonEmptyString(row.unit) ? { unit: row.unit } : {}),
    };
  });

  return {
    ok: true,
    value: {
      sourceFile: (d.sourceFile as string).trim(),
      kind: d.kind as DocumentKind,
      vendor: (d.vendor as string).trim(),
      ...(isNonEmptyString(d.vendorEmail) ? { vendorEmail: d.vendorEmail.trim() } : {}),
      documentNumber: (d.documentNumber as string).trim(),
      currency: (d.currency as string).trim().toUpperCase(),
      amount: d.amount as number,
      ...(isFiniteNumber(d.subtotal) ? { subtotal: d.subtotal } : {}),
      ...(isFiniteNumber(d.taxAmount) ? { taxAmount: d.taxAmount } : {}),
      ...(isNonEmptyString(d.taxId) ? { taxId: d.taxId.trim() } : {}),
      ...(isFiniteNumber(d.confidence) ? { confidence: d.confidence } : {}),
      issueDate: d.issueDate as string,
      ...(isIsoDate(d.dueDate) ? { dueDate: d.dueDate } : {}),
      ...(isNonEmptyString(d.billingPeriod) ? { billingPeriod: d.billingPeriod.trim() } : {}),
      ...(isNonEmptyString(d.poNumber) ? { poNumber: d.poNumber.trim() } : {}),
      ...(typeof d.autoRenew === "boolean" ? { autoRenew: d.autoRenew } : {}),
      ...(isIsoDate(d.renewalDate) ? { renewalDate: d.renewalDate } : {}),
      ...(isFiniteNumber(d.noticeDays) ? { noticeDays: d.noticeDays } : {}),
      ...(isFiniteNumber(d.hourlyRate) ? { hourlyRate: d.hourlyRate } : {}),
      lineItems,
      ...(isNonEmptyString(d.notes) ? { notes: d.notes.trim() } : {}),
    },
  };
}

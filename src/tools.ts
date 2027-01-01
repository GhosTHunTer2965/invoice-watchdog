import { readdirSync, readFileSync, existsSync, statSync } from "node:fs";
import { join, basename, extname } from "node:path";
import { detectAnomalies } from "./checks.ts";
import { findContract, findVendorHistory, recordInvoiceInMemory } from "./memory.ts";
import { validateExtractedDocument } from "./types.ts";
import type {
  AnomalyFinding,
  EmailDraft,
  ExtractedDocument,
  LineItem,
  MemoryStore,
  SkippedFile,
} from "./types.ts";

export const TEXT_EXTENSIONS = new Set([".txt", ".md", ".csv", ".json"]);
export const BINARY_MIME_TYPES: Record<string, string> = {
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
};
export const MAX_BINARY_BYTES = 15 * 1024 * 1024; // 15 MB

export function isSupportedDocument(filename: string): boolean {
  const ext = extname(filename).toLowerCase();
  return TEXT_EXTENSIONS.has(ext) || ext in BINARY_MIME_TYPES;
}

export function getBinaryMimeType(filename: string): string | undefined {
  return BINARY_MIME_TYPES[extname(filename).toLowerCase()];
}

export interface PendingInlineAttachment {
  filename: string;
  mimeType: string;
  dataBase64: string;
}

export interface AgentContext {
  docsDir: string;
  asOfDate: string;
  dryRun: boolean;
  agencyName: string;
  contactName: string;
  contactEmail: string;
  memory: MemoryStore;
  extractedDocuments: ExtractedDocument[];
  findings: AnomalyFinding[];
  emailDrafts: EmailDraft[];
  skippedFiles: SkippedFile[];
  pendingAttachments: PendingInlineAttachment[];
}

export interface GeminiFunctionDeclaration {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export const GEMINI_TOOL_DECLARATIONS: GeminiFunctionDeclaration[] = [
  {
    name: "list_documents",
    description: "List all invoice and contract files waiting to be audited in the inbox folder.",
    parameters: {
      type: "OBJECT",
      properties: {},
    },
  },
  {
    name: "read_document",
    description:
      "Read one document file from the inbox folder. Supports text (.txt, .md, .csv, .json) as well as PDFs and images (.pdf, .png, .jpg, .jpeg, .webp) attached multimodally for visual extraction.",
    parameters: {
      type: "OBJECT",
      properties: {
        filename: { type: "STRING", description: "Exact filename returned by list_documents." },
      },
      required: ["filename"],
    },
  },
  {
    name: "lookup_contract",
    description: "Look up the active vendor contract and billing rules (agreed rate, PO requirement, renewal notice days).",
    parameters: {
      type: "OBJECT",
      properties: {
        vendor: { type: "STRING", description: "Vendor name, e.g. 'Figma' or 'Slack'." },
      },
      required: ["vendor"],
    },
  },
  {
    name: "lookup_vendor_history",
    description: "Look up past invoices paid to a vendor to compare amounts, billing periods, and dates.",
    parameters: {
      type: "OBJECT",
      properties: {
        vendor: { type: "STRING", description: "Vendor name." },
      },
      required: ["vendor"],
    },
  },
  {
    name: "check_anomalies",
    description:
      "Validate an extracted invoice or contract JSON object and run deterministic leak/deadline checks against history and active contracts.",
    parameters: {
      type: "OBJECT",
      properties: {
        document: {
          type: "OBJECT",
          description: "Structured document fields extracted from read_document.",
          properties: {
            sourceFile: { type: "STRING" },
            kind: { type: "STRING", enum: ["invoice", "contract", "credit_note"] },
            vendor: { type: "STRING" },
            vendorEmail: { type: "STRING" },
            documentNumber: { type: "STRING" },
            currency: { type: "STRING" },
            amount: { type: "NUMBER" },
            subtotal: { type: "NUMBER" },
            taxAmount: { type: "NUMBER" },
            taxId: { type: "STRING" },
            confidence: { type: "NUMBER", description: "0.0 to 1.0 extraction confidence score" },
            issueDate: { type: "STRING", description: "YYYY-MM-DD" },
            dueDate: { type: "STRING", description: "YYYY-MM-DD" },
            billingPeriod: { type: "STRING" },
            poNumber: { type: "STRING" },
            autoRenew: { type: "BOOLEAN" },
            renewalDate: { type: "STRING", description: "YYYY-MM-DD" },
            noticeDays: { type: "NUMBER" },
            hourlyRate: { type: "NUMBER" },
            lineItems: {
              type: "ARRAY",
              items: {
                type: "OBJECT",
                properties: {
                  description: { type: "STRING" },
                  quantity: { type: "NUMBER" },
                  unitPrice: { type: "NUMBER" },
                  total: { type: "NUMBER" },
                  unit: { type: "STRING" },
                },
                required: ["description", "quantity", "unitPrice", "total"],
              },
            },
            notes: { type: "STRING" },
          },
          required: [
            "sourceFile",
            "kind",
            "vendor",
            "documentNumber",
            "currency",
            "amount",
            "issueDate",
            "lineItems",
          ],
        },
      },
      required: ["document"],
    },
  },
  {
    name: "create_email_draft",
    description:
      "Save a polite, factual dispute, clarification, or non-renewal email draft for human approval. Never sends automatically.",
    parameters: {
      type: "OBJECT",
      properties: {
        to: { type: "STRING", description: "Vendor billing/support email address." },
        subject: { type: "STRING" },
        body: { type: "STRING" },
        vendor: { type: "STRING" },
        documentNumber: { type: "STRING" },
        relatedFindingIds: {
          type: "ARRAY",
          items: { type: "STRING" },
        },
      },
      required: ["to", "subject", "body", "vendor", "documentNumber", "relatedFindingIds"],
    },
  },
  {
    name: "record_invoice",
    description:
      "Save a verified invoice into historical memory so future runs can detect duplicates and price drift.",
    parameters: {
      type: "OBJECT",
      properties: {
        documentNumber: { type: "STRING" },
      },
      required: ["documentNumber"],
    },
  },
];

export function executeTool(
  ctx: AgentContext,
  toolName: string,
  args: Record<string, unknown>,
): Record<string, unknown> {
  switch (toolName) {
    case "list_documents": {
      if (!existsSync(ctx.docsDir)) {
        return { files: [], error: `Folder not found: ${ctx.docsDir}` };
      }
      const files = readdirSync(ctx.docsDir)
        .filter((f) => isSupportedDocument(f))
        .sort()
        .map((filename) => {
          const mimeType = getBinaryMimeType(filename);
          return {
            filename,
            format: mimeType ? "binary" : "text",
            ...(mimeType ? { mimeType } : {}),
          };
        });
      return { files, filenames: files.map((f) => f.filename), count: files.length };
    }

    case "read_document": {
      const requested = basename(String(args.filename ?? ""));
      const fullPath = join(ctx.docsDir, requested);
      if (!requested || !existsSync(fullPath)) {
        return { error: `Document not found: ${requested}` };
      }

      const mimeType = getBinaryMimeType(requested);
      if (mimeType) {
        const sizeBytes = statSync(fullPath).size;
        if (sizeBytes > MAX_BINARY_BYTES) {
          const reason = `File exceeds ${(MAX_BINARY_BYTES / 1024 / 1024).toFixed(0)} MB limit (${sizeBytes} bytes).`;
          ctx.skippedFiles.push({ filename: requested, reason });
          return { error: reason, filename: requested, format: "binary", mimeType, sizeBytes };
        }
        const dataBase64 = readFileSync(fullPath).toString("base64");
        ctx.pendingAttachments.push({ filename: requested, mimeType, dataBase64 });
        return {
          filename: requested,
          format: "binary",
          mimeType,
          sizeBytes,
          note: "Binary document attached as inlineData alongside this tool response. Inspect it visually to extract vendor, document number, dates, amounts, PO number, line items, and renewal terms.",
        };
      }

      return { filename: requested, format: "text", content: readFileSync(fullPath, "utf8") };
    }

    case "lookup_contract": {
      const vendor = String(args.vendor ?? "");
      const contract = findContract(ctx.memory, vendor);
      return contract ? { found: true, contract } : { found: false, contract: null };
    }

    case "lookup_vendor_history": {
      const vendor = String(args.vendor ?? "");
      const invoices = findVendorHistory(ctx.memory, vendor);
      return { vendor, count: invoices.length, invoices: invoices.slice(0, 10) };
    }

    case "check_anomalies": {
      const validated = validateExtractedDocument(args.document);
      if (!validated.ok) {
        return { ok: false, validationErrors: validated.errors };
      }
      const doc = validated.value;
      const alreadyIdx = ctx.extractedDocuments.findIndex(
        (d) => d.sourceFile === doc.sourceFile && d.documentNumber === doc.documentNumber,
      );
      if (alreadyIdx >= 0) {
        ctx.extractedDocuments[alreadyIdx] = doc;
      } else {
        ctx.extractedDocuments.push(doc);
      }

      const findings = detectAnomalies(doc, ctx.memory, ctx.asOfDate);
      for (const f of findings) {
        if (!ctx.findings.some((existing) => existing.id === f.id)) {
          ctx.findings.push(f);
        }
      }

      return {
        ok: true,
        documentNumber: doc.documentNumber,
        vendor: doc.vendor,
        findingCount: findings.length,
        findings,
      };
    }

    case "create_email_draft": {
      const to = String(args.to ?? "").trim();
      const subject = String(args.subject ?? "").trim();
      const body = String(args.body ?? "").trim();
      const vendor = String(args.vendor ?? "").trim();
      const documentNumber = String(args.documentNumber ?? "").trim();
      const relatedFindingIds = Array.isArray(args.relatedFindingIds)
        ? args.relatedFindingIds.map(String)
        : [];

      const id = `DRAFT-${ctx.emailDrafts.length + 1}`;
      const draft: EmailDraft = {
        id,
        to,
        subject,
        body,
        vendor,
        documentNumber,
        relatedFindingIds,
        status: "pending_human_approval",
      };
      ctx.emailDrafts.push(draft);
      return { saved: true, draftId: id, status: draft.status };
    }

    case "record_invoice": {
      const docNumber = String(args.documentNumber ?? "");
      const doc = ctx.extractedDocuments.find((d) => d.documentNumber === docNumber);
      if (!doc) {
        return { recorded: false, reason: `Document ${docNumber} has not been checked yet.` };
      }
      if (ctx.dryRun) {
        return { recorded: false, reason: "Dry-run enabled; history not mutated." };
      }
      return recordInvoiceInMemory(ctx.memory, doc);
    }

    default:
      return { error: `Unknown tool: ${toolName}` };
  }
}

/**
 * Deterministic parser for key:value text invoices/contracts used in --mode mock
 * so the agent runs end-to-end with zero API keys and deterministic evals.
 */
export function parseStructuredTextDocument(filename: string, rawText: string): ExtractedDocument {
  const fields = new Map<string, string>();
  const lineItems: LineItem[] = [];
  let inItems = false;

  for (const rawLine of rawText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;

    if (/^line items:/i.test(line)) {
      inItems = true;
      continue;
    }

    if (inItems && line.startsWith("-")) {
      // Format: - Description | qty=20 | unit=hour | unitPrice=95 | total=1900
      const parts = line.slice(1).split("|").map((p) => p.trim());
      const description = parts[0] || "Line item";
      let quantity = 1;
      let unitPrice = 0;
      let total = 0;
      let unit: string | undefined;

      for (const part of parts.slice(1)) {
        const [k, v] = part.split("=").map((s) => s.trim());
        const key = (k ?? "").toLowerCase();
        if (key === "qty" || key === "quantity") quantity = Number(v);
        else if (key === "unitprice" || key === "price") unitPrice = Number(v);
        else if (key === "total") total = Number(v);
        else if (key === "unit") unit = v;
      }

      lineItems.push({
        description,
        quantity: Number.isFinite(quantity) ? quantity : 1,
        unitPrice: Number.isFinite(unitPrice) ? unitPrice : 0,
        total: Number.isFinite(total) ? total : quantity * unitPrice,
        ...(unit ? { unit } : {}),
      });
      continue;
    }

    const colonIdx = line.indexOf(":");
    if (colonIdx > 0) {
      inItems = false;
      const key = line.slice(0, colonIdx).trim().toLowerCase();
      const value = line.slice(colonIdx + 1).trim();
      fields.set(key, value);
    }
  }

  const getNum = (key: string): number | undefined => {
    const v = fields.get(key);
    if (!v) return undefined;
    const cleaned = v.replace(/[$,\s]/g, "").replace(/\/hr$/i, "");
    const n = Number(cleaned);
    return Number.isFinite(n) ? n : undefined;
  };

  const kindRaw = (fields.get("type") ?? "invoice").toLowerCase();
  const kind =
    kindRaw === "contract"
      ? "contract"
      : kindRaw === "credit_note" || kindRaw === "credit note"
        ? "credit_note"
        : "invoice";
  const amount = getNum("amount") ?? getNum("total") ?? getNum("annual fee") ?? 0;
  const subtotal = getNum("subtotal");
  const taxAmount = getNum("tax") ?? getNum("tax amount") ?? getNum("gst") ?? getNum("vat");
  const confidence = getNum("confidence");
  const hourlyRate = getNum("hourly rate");
  const noticeDays = getNum("notice days");
  const autoRenewStr = (fields.get("auto renew") ?? "").toLowerCase();

  return {
    sourceFile: filename,
    kind,
    vendor: fields.get("vendor") ?? "Unknown Vendor",
    ...(fields.get("vendor email") ? { vendorEmail: fields.get("vendor email") } : {}),
    documentNumber: fields.get("document number") ?? filename.replace(/\.[^.]+$/, ""),
    currency: (fields.get("currency") ?? "USD").toUpperCase(),
    amount,
    ...(subtotal !== undefined ? { subtotal } : {}),
    ...(taxAmount !== undefined ? { taxAmount } : {}),
    ...(fields.get("tax id") || fields.get("gstin") || fields.get("vat id")
      ? { taxId: fields.get("tax id") ?? fields.get("gstin") ?? fields.get("vat id") }
      : {}),
    ...(confidence !== undefined ? { confidence } : {}),
    issueDate: fields.get("issue date") ?? "2026-12-01",
    ...(fields.get("due date") ? { dueDate: fields.get("due date") } : {}),
    ...(fields.get("billing period") ? { billingPeriod: fields.get("billing period") } : {}),
    ...(fields.get("po number") ? { poNumber: fields.get("po number") } : {}),
    ...(autoRenewStr === "true" || autoRenewStr === "yes" ? { autoRenew: true } : {}),
    ...(autoRenewStr === "false" || autoRenewStr === "no" ? { autoRenew: false } : {}),
    ...(fields.get("renewal date") ? { renewalDate: fields.get("renewal date") } : {}),
    ...(noticeDays !== undefined ? { noticeDays } : {}),
    ...(hourlyRate !== undefined ? { hourlyRate } : {}),
    lineItems:
      lineItems.length > 0
        ? lineItems
        : [{ description: `${kind} total`, quantity: 1, unitPrice: amount, total: amount }],
    ...(fields.get("notes") ? { notes: fields.get("notes") } : {}),
  };
}

export function buildDeterministicEmailDraft(
  ctx: AgentContext,
  doc: ExtractedDocument,
  findings: AnomalyFinding[],
): { to: string; subject: string; body: string } {
  const contract = findContract(ctx.memory, doc.vendor);
  const to = doc.vendorEmail ?? contract?.vendorEmail ?? `billing@${doc.vendor.toLowerCase().replace(/[^a-z0-9]+/g, "")}.example`;
  const hasRenewal = findings.some((f) => f.type === "auto_renewal_deadline");

  const subject = hasRenewal
    ? `Notice regarding upcoming auto-renewal — ${doc.vendor} (${doc.documentNumber})`
    : `Billing review needed — ${doc.vendor} Invoice ${doc.documentNumber}`;

  const bullets = findings
    .map((f, idx) => `${idx + 1}. ${f.title}\n   - Details: ${f.summary}`)
    .join("\n\n");

  const body = [
    `Hi ${doc.vendor} Billing Team,`,
    "",
    `I am writing on behalf of ${ctx.agencyName} regarding ${doc.kind} ${doc.documentNumber} dated ${doc.issueDate}. During our automated billing review, we flagged the following item(s) for confirmation before processing payment:`,
    "",
    bullets,
    "",
    hasRenewal
      ? "Please confirm receipt of this message and share our current seat count plus flexible renewal options before the cancellation notice window closes."
      : "Could you please pause collection on this invoice and send a corrected copy or written confirmation so we can resolve this promptly?",
    "",
    "Thank you,",
    ctx.contactName,
    `${ctx.agencyName}`,
    ctx.contactEmail,
  ].join("\n");

  return { to, subject, body };
}

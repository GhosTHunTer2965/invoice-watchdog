import { createHmac, createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  existsSync,
  readFileSync,
  writeFileSync,
  readdirSync,
  statSync,
  unlinkSync,
  copyFileSync,
  mkdirSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import { runAuditAgent } from "./agent.ts";
import { addDays, daysBetween } from "./checks.ts";
import { buildMailtoUrl, findingsToCsv, invoicesToCsv } from "./integrations/export.ts";
import { syncGmailAttachments } from "./integrations/gmail.ts";
import { sendWebhookAlert } from "./integrations/notify.ts";
import { getSupabaseStatus, pushAuditToSupabase } from "./integrations/supabase.ts";
import {
  deleteVendorRule,
  loadMemory,
  normalizeVendor,
  saveMemory,
  upsertVendorRule,
} from "./memory.ts";
import { writeOutputs } from "./report.ts";
import { BUNDLED_SAMPLE_DOCS, BUNDLED_SEED_HISTORY } from "./seedData.ts";
import { getBinaryMimeType, isSupportedDocument, MAX_BINARY_BYTES } from "./tools.ts";
import { convertToUsd } from "./types.ts";
import type {
  ApprovalStatus,
  AuditResult,
  ContractRecord,
  MemoryStore,
  ReviewState,
  VendorRule,
} from "./types.ts";

function loadDotEnv(envPath: string): void {
  if (!existsSync(envPath)) return;
  const content = readFileSync(envPath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    if (!(key in process.env)) {
      process.env[key] = val;
    }
  }
}

const ROOT_DIR = existsSync(resolve(process.cwd(), "src/dashboard.html"))
  ? process.cwd()
  : resolve(import.meta.dirname, "..");
loadDotEnv(resolve(ROOT_DIR, ".env"));

const IS_VERCEL = Boolean(process.env.VERCEL);
const TMP_ROOT = "/tmp/invoice-watchdog";
const BUNDLED_DOCS_DIR = resolve(ROOT_DIR, "sample-docs");
const SEED_HISTORY_PATH = resolve(ROOT_DIR, "data/seed-history.json");

const DOCS_DIR = IS_VERCEL
  ? join(TMP_ROOT, "docs")
  : resolve(ROOT_DIR, process.env.WATCHDOG_DOCS_DIR || "sample-docs");
const HISTORY_PATH = IS_VERCEL
  ? join(TMP_ROOT, "history.json")
  : resolve(ROOT_DIR, process.env.WATCHDOG_HISTORY_PATH || "data/history.json");
const OUT_DIR = IS_VERCEL ? join(TMP_ROOT, "output") : resolve(ROOT_DIR, "output");
const RESULT_PATH = join(OUT_DIR, "audit-result.json");
const REVIEWS_PATH = join(OUT_DIR, "approvals.json");
const DASHBOARD_HTML_PATH = resolve(ROOT_DIR, "src/dashboard.html");

function ensureRuntimeDirs(): void {
  if (!IS_VERCEL) return;
  mkdirSync(DOCS_DIR, { recursive: true });
  mkdirSync(OUT_DIR, { recursive: true });
  if (!existsSync(HISTORY_PATH)) {
    if (existsSync(SEED_HISTORY_PATH)) {
      copyFileSync(SEED_HISTORY_PATH, HISTORY_PATH);
    } else {
      writeFileSync(HISTORY_PATH, JSON.stringify(BUNDLED_SEED_HISTORY, null, 2) + "\n", "utf8");
    }
  }
  if (readdirSync(DOCS_DIR).length === 0) {
    if (existsSync(BUNDLED_DOCS_DIR)) {
      for (const file of readdirSync(BUNDLED_DOCS_DIR)) {
        if (isSupportedDocument(file)) {
          copyFileSync(join(BUNDLED_DOCS_DIR, file), join(DOCS_DIR, file));
        }
      }
    } else {
      for (const [file, content] of Object.entries(BUNDLED_SAMPLE_DOCS)) {
        writeFileSync(join(DOCS_DIR, file), content, "utf8");
      }
    }
  }
}
const PORT = Number(process.env.PORT || 4173);
const HOST = process.env.HOST || (process.env.PORT ? "0.0.0.0" : "127.0.0.1");

const DASHBOARD_PASSWORD = process.env.DASHBOARD_PASSWORD || "";
const DASHBOARD_USER = process.env.DASHBOARD_USER || "admin";
const AUTH_ENABLED = DASHBOARD_PASSWORD.length > 0;
const AUTH_SECRET =
  process.env.AUTH_SECRET ||
  (AUTH_ENABLED
    ? createHash("sha256").update(`iw-session-v1:${DASHBOARD_USER}:${DASHBOARD_PASSWORD}`).digest("hex")
    : randomBytes(32).toString("hex"));
const SESSION_COOKIE = "iw_session";
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function sha256Equal(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
}

function signSessionToken(username: string): string {
  const exp = Date.now() + SESSION_TTL_MS;
  const payload = Buffer.from(JSON.stringify({ u: username, exp })).toString("base64url");
  const sig = createHmac("sha256", AUTH_SECRET).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

function verifySessionToken(token: string | undefined): boolean {
  if (!token) return false;
  const dot = token.indexOf(".");
  if (dot <= 0) return false;
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = createHmac("sha256", AUTH_SECRET).update(payload).digest("base64url");
  if (!sha256Equal(sig, expected)) return false;
  try {
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { exp?: number };
    return typeof parsed.exp === "number" && parsed.exp > Date.now();
  } catch {
    return false;
  }
}

function parseCookies(req: IncomingMessage): Record<string, string> {
  const raw = req.headers.cookie;
  if (!raw) return {};
  const out: Record<string, string> = {};
  for (const part of raw.split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0) {
      out[part.slice(0, eq).trim()] = decodeURIComponent(part.slice(eq + 1).trim());
    }
  }
  return out;
}

function isAuthenticated(req: IncomingMessage): boolean {
  if (!AUTH_ENABLED) return true;
  const authHeader = req.headers.authorization;
  if (authHeader && /^Bearer\s+/i.test(authHeader)) {
    const bearerToken = authHeader.replace(/^Bearer\s+/i, "").trim();
    if (verifySessionToken(bearerToken)) return true;
  }
  const cookies = parseCookies(req);
  return verifySessionToken(cookies[SESSION_COOKIE]);
}

function buildCookieHeader(req: IncomingMessage, value: string, maxAgeSeconds: number): string {
  const isHttps =
    process.env.NODE_ENV === "production" ||
    String(req.headers["x-forwarded-proto"] || "").includes("https");
  return [
    `${SESSION_COOKIE}=${encodeURIComponent(value)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAgeSeconds}`,
    ...(isHttps ? ["Secure"] : []),
  ].join("; ");
}

function loadReviews(): ReviewState {
  if (!existsSync(REVIEWS_PATH)) return { findings: {}, drafts: {} };
  try {
    const raw = JSON.parse(readFileSync(REVIEWS_PATH, "utf8")) as ReviewState;
    return {
      findings: raw.findings ?? {},
      drafts: raw.drafts ?? {},
    };
  } catch {
    return { findings: {}, drafts: {} };
  }
}

function saveReviews(reviews: ReviewState): void {
  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(REVIEWS_PATH, JSON.stringify(reviews, null, 2) + "\n", "utf8");
}

function loadLatestAudit(): AuditResult | null {
  if (!existsSync(RESULT_PATH)) return null;
  try {
    return JSON.parse(readFileSync(RESULT_PATH, "utf8")) as AuditResult;
  } catch {
    return null;
  }
}

function listInboxFiles(): Array<{
  filename: string;
  format: "binary" | "text";
  mimeType: string;
  sizeBytes: number;
  modifiedAt: string;
}> {
  if (!existsSync(DOCS_DIR)) return [];
  return readdirSync(DOCS_DIR)
    .filter((f) => isSupportedDocument(f))
    .sort()
    .map((filename) => {
      const fullPath = join(DOCS_DIR, filename);
      const stat = statSync(fullPath);
      const binaryMime = getBinaryMimeType(filename);
      return {
        filename,
        format: binaryMime ? "binary" : "text",
        mimeType: binaryMime ?? "text/plain",
        sizeBytes: stat.size,
        modifiedAt: stat.mtime.toISOString(),
      };
    });
}

function computeAnalytics(memory: MemoryStore, audit: AuditResult | null, reviews: ReviewState) {
  const asOfDate = audit?.asOfDate ?? new Date().toISOString().slice(0, 10);

  // Spend by vendor (USD normalized)
  const vendorTotals = new Map<string, number>();
  const monthlyTotals = new Map<string, number>();

  for (const inv of memory.invoices) {
    const usd = inv.amountUsd ?? convertToUsd(inv.amount, inv.currency);
    vendorTotals.set(inv.vendor, (vendorTotals.get(inv.vendor) ?? 0) + usd);
    const month = inv.billingPeriod?.slice(0, 7) || inv.issueDate.slice(0, 7);
    monthlyTotals.set(month, (monthlyTotals.get(month) ?? 0) + usd);
  }

  const spendByVendor = [...vendorTotals.entries()]
    .map(([vendor, totalUsd]) => ({ vendor, totalUsd: Math.round(totalUsd * 100) / 100 }))
    .sort((a, b) => b.totalUsd - a.totalUsd);

  const monthlySpend = [...monthlyTotals.entries()]
    .map(([month, totalUsd]) => ({ month, totalUsd: Math.round(totalUsd * 100) / 100 }))
    .sort((a, b) => a.month.localeCompare(b.month));

  // Upcoming renewals timeline
  const renewals = memory.contracts
    .filter((c) => c.autoRenew && c.renewalDate)
    .map((c) => {
      const noticeDays = c.noticeDays ?? 0;
      const cancelByDate = addDays(c.renewalDate!, -noticeDays);
      const annualUsd = convertToUsd(
        c.agreedAnnualAmount ?? (c.agreedMonthlyAmount ? c.agreedMonthlyAmount * 12 : 0),
        c.currency,
      );
      return {
        vendor: c.vendor,
        category: c.category,
        currency: c.currency,
        renewalDate: c.renewalDate!,
        noticeDays,
        cancelByDate,
        daysUntilCancelBy: daysBetween(asOfDate, cancelByDate),
        daysUntilRenewal: daysBetween(asOfDate, c.renewalDate!),
        estimatedValueUsd: Math.round(annualUsd * 100) / 100,
      };
    })
    .sort((a, b) => a.daysUntilCancelBy - b.daysUntilCancelBy);

  const findings = audit?.findings ?? [];
  const totalSavingsUsd = Math.round(
    findings.reduce((s, f) => s + (f.estimatedImpactUsd ?? 0), 0) * 100,
  ) / 100;
  const recoveredSavingsUsd = Math.round(
    findings
      .filter((f) => reviews.findings[f.id]?.status === "approved")
      .reduce((s, f) => s + (f.estimatedImpactUsd ?? 0), 0) * 100,
  ) / 100;

  return {
    asOfDate,
    spendByVendor,
    monthlySpend,
    renewals,
    totalSavingsUsd,
    recoveredSavingsUsd,
    totalInvoicesTracked: memory.invoices.length,
  };
}

function buildState() {
  const memory = loadMemory(HISTORY_PATH);
  const audit = loadLatestAudit();
  const reviews = loadReviews();

  const mailtoLinks: Record<string, string> = {};
  for (const d of audit?.emailDrafts ?? []) {
    const rev = reviews.drafts[d.id];
    mailtoLinks[d.id] = buildMailtoUrl({
      to: rev?.to ?? d.to,
      subject: rev?.subject ?? d.subject,
      body: rev?.body ?? d.body,
    });
  }

  return {
    agencyName: process.env.AGENCY_NAME || memory.agencyName,
    authEnabled: AUTH_ENABLED,
    hasGeminiKey: Boolean(process.env.GEMINI_API_KEY),
    geminiModel: process.env.GEMINI_MODEL || "gemini-2.5-flash",
    integrations: {
      gemini: Boolean(process.env.GEMINI_API_KEY),
      webhook: Boolean(process.env.WEBHOOK_URL),
      gmail: Boolean(process.env.GMAIL_ACCESS_TOKEN),
      supabase: getSupabaseStatus(),
    },
    docsDir: DOCS_DIR,
    inboxFiles: listInboxFiles(),
    audit,
    mailtoLinks,
    reviews,
    memory,
    analytics: computeAnalytics(memory, audit, reviews),
  };
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req: IncomingMessage, maxBytes = 25 * 1024 * 1024): Promise<Record<string, unknown>> {
  return new Promise((resolvePromise, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("Request body exceeds size limit."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8").trim();
        resolvePromise(text ? (JSON.parse(text) as Record<string, unknown>) : {});
      } catch {
        reject(new Error("Invalid JSON body."));
      }
    });
    req.on("error", reject);
  });
}

function sanitizeUploadFilename(raw: string): string {
  const base = basename(raw).replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return base || `upload-${Date.now()}.txt`;
}

export default async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  ensureRuntimeDirs();
  const method = req.method ?? "GET";
  const urlObj = new URL(req.url ?? "/", `http://${HOST}:${PORT}`);
  const rewrittenPath = urlObj.searchParams.get("__path");
  const pathname = rewrittenPath
    ? (rewrittenPath.startsWith("/") ? rewrittenPath.replace(/\/+/g, "/") : `/${rewrittenPath}`)
    : urlObj.pathname;

  try {
    // Serve dashboard UI
    if (method === "GET" && (pathname === "/" || pathname === "/index.html")) {
      const html = readFileSync(DASHBOARD_HTML_PATH, "utf8");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(html);
      return;
    }

    if (method === "GET" && pathname === "/api/health") {
      sendJson(res, 200, { ok: true, authEnabled: AUTH_ENABLED });
      return;
    }

    if (method === "POST" && pathname === "/api/auth/login") {
      if (!AUTH_ENABLED) {
        sendJson(res, 200, { ok: true, authEnabled: false });
        return;
      }
      const body = await readJsonBody(req);
      const user = String(body.username ?? DASHBOARD_USER).trim();
      const pass = String(body.password ?? "");
      if (!sha256Equal(user, DASHBOARD_USER) || !sha256Equal(pass, DASHBOARD_PASSWORD)) {
        sendJson(res, 401, { error: "Invalid username or password." });
        return;
      }
      const token = signSessionToken(user);
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Set-Cookie": buildCookieHeader(req, token, Math.floor(SESSION_TTL_MS / 1000)),
        "Cache-Control": "no-store",
      });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (method === "POST" && pathname === "/api/auth/logout") {
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Set-Cookie": buildCookieHeader(req, "", 0),
        "Cache-Control": "no-store",
      });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    // Protect all remaining /api/* endpoints when DASHBOARD_PASSWORD is set
    if (pathname.startsWith("/api/") && !isAuthenticated(req)) {
      sendJson(res, 401, { error: "Authentication required.", authRequired: true });
      return;
    }

    if (method === "GET" && pathname === "/api/state") {
      sendJson(res, 200, buildState());
      return;
    }

    if (method === "GET" && pathname === "/api/analytics") {
      const state = buildState();
      sendJson(res, 200, state.analytics);
      return;
    }

    // Stream raw document for side-by-side preview
    if (method === "GET" && pathname.startsWith("/api/documents/") && pathname.endsWith("/raw")) {
      const encoded = pathname.slice("/api/documents/".length, -"/raw".length);
      const safeName = basename(decodeURIComponent(encoded));
      const fullPath = join(DOCS_DIR, safeName);
      if (!safeName || !existsSync(fullPath) || !isSupportedDocument(safeName)) {
        sendJson(res, 404, { error: "Document not found." });
        return;
      }
      const mime = getBinaryMimeType(safeName) ?? "text/plain; charset=utf-8";
      const data = readFileSync(fullPath);
      res.writeHead(200, {
        "Content-Type": mime,
        "Content-Disposition": `inline; filename="${safeName}"`,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
      });
      res.end(data);
      return;
    }

    // CSV Export for accounting tools (QuickBooks / Xero / Zoho / Google Sheets)
    if (method === "GET" && pathname === "/api/export/csv") {
      const kind = urlObj.searchParams.get("kind") === "invoices" ? "invoices" : "findings";
      const memory = loadMemory(HISTORY_PATH);
      const audit = loadLatestAudit();
      const reviews = loadReviews();

      const csv =
        kind === "invoices"
          ? invoicesToCsv(memory.invoices)
          : findingsToCsv(audit?.findings ?? [], reviews);
      const filename =
        kind === "invoices" ? "invoice-watchdog-invoices.csv" : "invoice-watchdog-findings.csv";

      res.writeHead(200, {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Cache-Control": "no-store",
      });
      res.end(csv);
      return;
    }

    // Trigger an audit run
    if (method === "POST" && pathname === "/api/run") {
      const body = await readJsonBody(req);
      const requestedMode = String(body.mode ?? (process.env.GEMINI_API_KEY ? "gemini" : "mock"));
      const mode: "gemini" | "mock" = requestedMode === "gemini" ? "gemini" : "mock";
      const asOfDate =
        typeof body.asOfDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.asOfDate)
          ? body.asOfDate
          : "2026-12-20";
      const dryRun = body.dryRun !== false;

      if (mode === "gemini" && !process.env.GEMINI_API_KEY) {
        sendJson(res, 400, {
          error: "GEMINI_API_KEY is not configured in .env. Switch to Mock mode or add your key first.",
        });
        return;
      }

      const memory = loadMemory(HISTORY_PATH);
      const result = await runAuditAgent({
        docsDir: DOCS_DIR,
        asOfDate,
        mode,
        model: process.env.GEMINI_MODEL || "gemini-2.5-flash",
        apiKey: process.env.GEMINI_API_KEY,
        dryRun,
        agencyName: process.env.AGENCY_NAME || memory.agencyName,
        contactName: process.env.AGENCY_CONTACT_NAME || "Alex Patel",
        contactEmail: process.env.AGENCY_CONTACT_EMAIL || "finance@northstardigital.example",
        memory,
      });

      if (!dryRun) {
        saveMemory(HISTORY_PATH, memory);
      }

      writeOutputs(OUT_DIR, result);
      sendJson(res, 200, { ok: true, state: buildState() });
      return;
    }

    // Upload a PDF, image, or text invoice
    if (method === "POST" && pathname === "/api/upload") {
      const body = await readJsonBody(req);
      const rawName = String(body.filename ?? "");
      const contentBase64 = String(body.contentBase64 ?? "");
      const filename = sanitizeUploadFilename(rawName);

      if (!isSupportedDocument(filename)) {
        sendJson(res, 400, {
          error: "Unsupported file type. Upload .pdf, .png, .jpg, .jpeg, .webp, .txt, .md, .csv, or .json.",
        });
        return;
      }

      const buffer = Buffer.from(contentBase64, "base64");
      if (buffer.length === 0) {
        sendJson(res, 400, { error: "Uploaded file is empty." });
        return;
      }
      if (buffer.length > MAX_BINARY_BYTES) {
        sendJson(res, 400, { error: "File exceeds 15 MB limit." });
        return;
      }

      mkdirSync(DOCS_DIR, { recursive: true });
      writeFileSync(join(DOCS_DIR, filename), buffer);
      sendJson(res, 200, { ok: true, filename, sizeBytes: buffer.length, state: buildState() });
      return;
    }

    // Delete a document from the inbox folder
    if (method === "DELETE" && pathname.startsWith("/api/documents/")) {
      const requested = decodeURIComponent(pathname.slice("/api/documents/".length));
      const safeName = basename(requested);
      const fullPath = join(DOCS_DIR, safeName);
      if (!safeName || !existsSync(fullPath)) {
        sendJson(res, 404, { error: "Document not found." });
        return;
      }
      unlinkSync(fullPath);
      sendJson(res, 200, { ok: true, state: buildState() });
      return;
    }

    // Review a finding (approve / dismiss / pending)
    if (method === "POST" && pathname === "/api/reviews/finding") {
      const body = await readJsonBody(req);
      const findingId = String(body.findingId ?? "").trim();
      const status = String(body.status ?? "");
      if (!findingId || !["pending", "approved", "dismissed"].includes(status)) {
        sendJson(res, 400, { error: "Invalid findingId or status." });
        return;
      }

      const reviews = loadReviews();
      reviews.findings[findingId] = {
        status: status as "pending" | "approved" | "dismissed",
        ...(typeof body.note === "string" && body.note.trim() ? { note: body.note.trim() } : {}),
        updatedAt: new Date().toISOString(),
      };
      saveReviews(reviews);
      sendJson(res, 200, { ok: true, reviews, analytics: computeAnalytics(loadMemory(HISTORY_PATH), loadLatestAudit(), reviews) });
      return;
    }

    // Review / edit an email draft (never sends automatically)
    if (method === "POST" && pathname === "/api/reviews/draft") {
      const body = await readJsonBody(req);
      const draftId = String(body.draftId ?? "").trim();
      const status = String(body.status ?? "pending_human_approval");
      if (!draftId || !["pending_human_approval", "approved", "dismissed"].includes(status)) {
        sendJson(res, 400, { error: "Invalid draftId or status." });
        return;
      }

      const reviews = loadReviews();
      const prev = reviews.drafts[draftId];
      reviews.drafts[draftId] = {
        status: status as ApprovalStatus,
        ...(typeof body.to === "string" ? { to: body.to.trim() } : prev?.to ? { to: prev.to } : {}),
        ...(typeof body.subject === "string"
          ? { subject: body.subject.trim() }
          : prev?.subject
            ? { subject: prev.subject }
            : {}),
        ...(typeof body.body === "string" ? { body: body.body } : prev?.body ? { body: prev.body } : {}),
        updatedAt: new Date().toISOString(),
      };
      saveReviews(reviews);

      const audit = loadLatestAudit();
      const baseDraft = audit?.emailDrafts.find((d) => d.id === draftId);
      if (baseDraft) {
        const merged = reviews.drafts[draftId];
        const draftsDir = join(OUT_DIR, "drafts");
        mkdirSync(draftsDir, { recursive: true });
        const safeName = `${baseDraft.id}-${baseDraft.vendor.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.txt`;
        const draftText = [
          `STATUS: ${merged.status}`,
          `TO: ${merged.to ?? baseDraft.to}`,
          `SUBJECT: ${merged.subject ?? baseDraft.subject}`,
          `RELATED_FINDINGS: ${baseDraft.relatedFindingIds.join(", ")}`,
          "---",
          "",
          merged.body ?? baseDraft.body,
          "",
        ].join("\n");
        writeFileSync(join(draftsDir, safeName), draftText, "utf8");
      }

      const state = buildState();
      sendJson(res, 200, { ok: true, reviews, mailtoLinks: state.mailtoLinks });
      return;
    }

    // Add or update a vendor contract
    if (method === "POST" && pathname === "/api/contracts") {
      const body = await readJsonBody(req);
      const vendor = String(body.vendor ?? "").trim();
      const vendorEmail = String(body.vendorEmail ?? "").trim();
      if (!vendor || !vendorEmail) {
        sendJson(res, 400, { error: "vendor and vendorEmail are required." });
        return;
      }

      const categoryRaw = String(body.category ?? "saas");
      const category: ContractRecord["category"] =
        categoryRaw === "contractor" || categoryRaw === "cloud" || categoryRaw === "retainer"
          ? categoryRaw
          : "saas";

      const numOrUndef = (v: unknown): number | undefined => {
        if (v === "" || v === null || v === undefined) return undefined;
        const n = Number(v);
        return Number.isFinite(n) && n >= 0 ? n : undefined;
      };

      const record: ContractRecord = {
        vendor,
        vendorEmail,
        category,
        currency: String(body.currency ?? "USD").trim().toUpperCase() || "USD",
        requiresPo: Boolean(body.requiresPo),
        requiresTaxId: Boolean(body.requiresTaxId),
        ...(numOrUndef(body.expectedTaxRatePct) !== undefined
          ? { expectedTaxRatePct: numOrUndef(body.expectedTaxRatePct) }
          : {}),
        autoRenew: Boolean(body.autoRenew),
        ...(numOrUndef(body.agreedMonthlyAmount) !== undefined
          ? { agreedMonthlyAmount: numOrUndef(body.agreedMonthlyAmount) }
          : {}),
        ...(numOrUndef(body.agreedAnnualAmount) !== undefined
          ? { agreedAnnualAmount: numOrUndef(body.agreedAnnualAmount) }
          : {}),
        ...(numOrUndef(body.agreedHourlyRate) !== undefined
          ? { agreedHourlyRate: numOrUndef(body.agreedHourlyRate) }
          : {}),
        ...(numOrUndef(body.noticeDays) !== undefined ? { noticeDays: numOrUndef(body.noticeDays) } : {}),
        ...(typeof body.renewalDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.renewalDate)
          ? { renewalDate: body.renewalDate }
          : {}),
        ...(typeof body.notes === "string" && body.notes.trim() ? { notes: body.notes.trim() } : {}),
      };

      const memory = loadMemory(HISTORY_PATH);
      const idx = memory.contracts.findIndex(
        (c) => normalizeVendor(c.vendor) === normalizeVendor(vendor),
      );
      if (idx >= 0) memory.contracts[idx] = record;
      else memory.contracts.push(record);
      saveMemory(HISTORY_PATH, memory);

      sendJson(res, 200, { ok: true, state: buildState() });
      return;
    }

    // Add or update custom vendor ignore/tolerance rule (feedback loop)
    if (method === "POST" && pathname === "/api/rules") {
      const body = await readJsonBody(req);
      const vendor = String(body.vendor ?? "").trim();
      if (!vendor) {
        sendJson(res, 400, { error: "vendor is required." });
        return;
      }

      const numOrUndef = (v: unknown): number | undefined => {
        if (v === "" || v === null || v === undefined) return undefined;
        const n = Number(v);
        return Number.isFinite(n) && n >= 0 ? n : undefined;
      };

      const rule: VendorRule = {
        vendor,
        ...(numOrUndef(body.ignorePriceIncreaseUnderPct) !== undefined
          ? { ignorePriceIncreaseUnderPct: numOrUndef(body.ignorePriceIncreaseUnderPct) }
          : {}),
        ...(typeof body.ignoreMissingPo === "boolean" ? { ignoreMissingPo: body.ignoreMissingPo } : {}),
        ...(typeof body.ignoreTaxChecks === "boolean" ? { ignoreTaxChecks: body.ignoreTaxChecks } : {}),
        ...(typeof body.note === "string" && body.note.trim() ? { note: body.note.trim() } : {}),
        updatedAt: new Date().toISOString(),
      };

      const memory = loadMemory(HISTORY_PATH);
      upsertVendorRule(memory, rule);
      saveMemory(HISTORY_PATH, memory);
      sendJson(res, 200, { ok: true, state: buildState() });
      return;
    }

    if (method === "DELETE" && pathname.startsWith("/api/rules/")) {
      const vendor = decodeURIComponent(pathname.slice("/api/rules/".length));
      const memory = loadMemory(HISTORY_PATH);
      deleteVendorRule(memory, vendor);
      saveMemory(HISTORY_PATH, memory);
      sendJson(res, 200, { ok: true, state: buildState() });
      return;
    }

    // Preview or send Slack/Discord webhook digest
    if (method === "POST" && pathname === "/api/notify/test") {
      const audit = loadLatestAudit();
      if (!audit) {
        sendJson(res, 400, { error: "Run an audit first before generating an alert." });
        return;
      }
      const memory = loadMemory(HISTORY_PATH);
      const result = await sendWebhookAlert(audit, process.env.AGENCY_NAME || memory.agencyName);
      sendJson(res, 200, result);
      return;
    }

    // Trigger Gmail attachment sync
    if (method === "POST" && pathname === "/api/gmail/sync") {
      const result = await syncGmailAttachments(DOCS_DIR);
      sendJson(res, 200, { ...result, state: buildState() });
      return;
    }

    // Trigger Supabase sync
    if (method === "POST" && pathname === "/api/supabase/sync") {
      const audit = loadLatestAudit();
      if (!audit) {
        sendJson(res, 400, { error: "Run an audit first before syncing to Supabase." });
        return;
      }
      const result = await pushAuditToSupabase(audit, loadMemory(HISTORY_PATH));
      sendJson(res, 200, result);
      return;
    }

    // Reset memory back to seed
    if (method === "POST" && pathname === "/api/history/reset") {
      if (existsSync(SEED_HISTORY_PATH)) {
        copyFileSync(SEED_HISTORY_PATH, HISTORY_PATH);
      } else {
        writeFileSync(HISTORY_PATH, JSON.stringify(BUNDLED_SEED_HISTORY, null, 2) + "\n", "utf8");
      }
      saveReviews({ findings: {}, drafts: {} });
      sendJson(res, 200, { ok: true, state: buildState() });
      return;
    }

    sendJson(res, 404, { error: "Not found" });
  } catch (err) {
    console.error("Server error:", err);
    sendJson(res, 500, { error: err instanceof Error ? err.message : "Internal server error" });
  }
}

if (!IS_VERCEL && process.argv[1]?.endsWith("server.ts")) {
  const server = createServer((req, res) => {
    void handleRequest(req, res);
  });

  server.listen(PORT, HOST, () => {
    console.log("");
    console.log("================================================");
    console.log("  INVOICE WATCHDOG — APPROVAL DASHBOARD (v2)");
    console.log("================================================");
    console.log(`URL:          http://${HOST}:${PORT}`);
    console.log(`Auth gate:    ${AUTH_ENABLED ? `enabled (user: ${DASHBOARD_USER})` : "disabled (local mode — set DASHBOARD_PASSWORD to enable)"}`);
    console.log(`Docs folder:  ${DOCS_DIR}`);
    console.log(`Gemini key:   ${process.env.GEMINI_API_KEY ? "configured" : "not set (mock mode)"}`);
    console.log(`Webhook:      ${process.env.WEBHOOK_URL ? "configured" : "preview mode"}`);
    console.log(`Gmail API:    ${process.env.GMAIL_ACCESS_TOKEN ? "configured" : "not set"}`);
    console.log(`Supabase:     ${getSupabaseStatus().configured ? "configured" : "local JSON mode"}`);
    console.log("");
  });
}

import {
  buildDeterministicEmailDraft,
  executeTool,
  GEMINI_TOOL_DECLARATIONS,
  parseStructuredTextDocument,
} from "./tools.ts";
import type { AgentContext } from "./tools.ts";
import type { AuditResult, ToolTraceEntry } from "./types.ts";

export interface RunAgentOptions {
  docsDir: string;
  asOfDate: string;
  mode: "gemini" | "mock";
  model: string;
  apiKey?: string;
  dryRun: boolean;
  maxSteps?: number;
  agencyName: string;
  contactName: string;
  contactEmail: string;
  memory: AgentContext["memory"];
}

function preview(obj: unknown): string {
  const s = JSON.stringify(obj);
  return s.length > 180 ? s.slice(0, 177) + "..." : s;
}

function makeSystemPrompt(ctx: AgentContext): string {
  return [
    `You are Invoice Watchdog, a meticulous financial operations AI agent for ${ctx.agencyName}.`,
    `Today's audit date (asOfDate) is ${ctx.asOfDate}.`,
    "",
    "Your goal:",
    "1. Call list_documents to see all pending invoices and contracts.",
    "2. For each file, call read_document to inspect its raw text.",
    "3. Extract the exact structured fields (use YYYY-MM-DD dates, numeric amounts, exact documentNumber and sourceFile).",
    "4. Call lookup_contract and lookup_vendor_history for each vendor to confirm context.",
    "5. Call check_anomalies with the extracted document object so deterministic checks verify duplicates, price hikes, rate overages, missing POs, overdue invoices, and auto-renewal notice windows.",
    "6. Whenever check_anomalies returns one or more findings for a document, call create_email_draft with a concise, polite, factual email referencing the exact numbers, dates, and finding IDs. Never invent numbers or send emails automatically.",
    "7. For invoices that are NOT exact duplicate charges, call record_invoice so history stays up to date.",
    "8. Finish with a brief executive summary highlighting total estimated financial exposure, urgent deadlines, and which items are ready for human approval.",
    "",
    `Sign email drafts as:\n${ctx.contactName}\n${ctx.agencyName}\n${ctx.contactEmail}`,
  ].join("\n");
}

interface GeminiContentPart {
  text?: string;
  inlineData?: { mimeType: string; data: string };
  functionCall?: { name: string; args?: Record<string, unknown> };
  functionResponse?: { name: string; response: Record<string, unknown> };
}

interface GeminiContent {
  role: "user" | "model";
  parts: GeminiContentPart[];
}

interface GeminiResponse {
  candidates?: Array<{
    content?: GeminiContent;
  }>;
  error?: { message?: string };
}

async function runGeminiLoop(
  ctx: AgentContext,
  opts: RunAgentOptions,
  toolTrace: ToolTraceEntry[],
): Promise<string> {
  const apiKey = opts.apiKey;
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY is missing. Set it in your environment or run with --mode mock.");
  }

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(opts.model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const maxSteps = opts.maxSteps ?? 30;

  const contents: GeminiContent[] = [
    {
      role: "user",
      parts: [
        {
          text: `Audit all pending documents in the inbox folder as of ${ctx.asOfDate}. Follow your instructions carefully and draft emails for every flagged document.`,
        },
      ],
    },
  ];

  const systemPrompt = makeSystemPrompt(ctx);

  // Core agent loop: observe -> decide -> call tool -> inspect result -> repeat
  for (let step = 1; step <= maxSteps; step++) {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents,
        tools: [{ functionDeclarations: GEMINI_TOOL_DECLARATIONS }],
        generationConfig: { temperature: 0.1 },
      }),
    });

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Gemini API error (${res.status}): ${text}`);
    }

    const data = (await res.json()) as GeminiResponse;
    if (data.error?.message) {
      throw new Error(`Gemini API error: ${data.error.message}`);
    }

    const modelContent = data.candidates?.[0]?.content;
    if (!modelContent?.parts?.length) {
      return "Audit completed (empty final message from model).";
    }

    contents.push(modelContent);

    const functionCalls = modelContent.parts.filter((p) => p.functionCall);
    if (functionCalls.length === 0) {
      const finalText = modelContent.parts
        .map((p) => p.text ?? "")
        .join("\n")
        .trim();
      return finalText || "Audit completed.";
    }

    const responseParts: GeminiContentPart[] = [];
    for (const part of functionCalls) {
      const call = part.functionCall!;
      const args = (call.args ?? {}) as Record<string, unknown>;
      const result = executeTool(ctx, call.name, args);

      toolTrace.push({
        step,
        toolName: call.name,
        args,
        resultPreview: preview(result),
      });

      responseParts.push({
        functionResponse: {
          name: call.name,
          response: result,
        },
      });
    }

    contents.push({
      role: "user",
      parts: responseParts,
    });

    // Attach any PDF/image files returned by read_document so Gemini inspects them natively
    if (ctx.pendingAttachments.length > 0) {
      const attachmentParts: GeminiContentPart[] = [];
      for (const att of ctx.pendingAttachments) {
        attachmentParts.push({
          text: `Attached document for extraction (sourceFile: "${att.filename}"):`,
        });
        attachmentParts.push({
          inlineData: {
            mimeType: att.mimeType,
            data: att.dataBase64,
          },
        });
      }
      ctx.pendingAttachments.length = 0;
      contents.push({
        role: "user",
        parts: attachmentParts,
      });
    }
  }

  return `Stopped after reaching maxSteps (${maxSteps}). Review partial findings above.`;
}

function runMockLoop(ctx: AgentContext, toolTrace: ToolTraceEntry[]): string {
  let step = 1;
  const runTool = (name: string, args: Record<string, unknown> = {}) => {
    const result = executeTool(ctx, name, args);
    toolTrace.push({
      step: step++,
      toolName: name,
      args,
      resultPreview: preview(result),
    });
    return result;
  };

  const listResult = runTool("list_documents");
  const files = (listResult.filenames as string[]) ?? [];

  for (const filename of files) {
    const readResult = runTool("read_document", { filename });
    if (readResult.format === "binary") {
      // Mock mode cannot run multimodal OCR on PDF/image bytes — clear pending attachment and log skip.
      ctx.pendingAttachments.length = 0;
      ctx.skippedFiles.push({
        filename,
        reason: `Binary file (${String(readResult.mimeType)}) requires Gemini mode (--mode gemini with GEMINI_API_KEY) for multimodal extraction.`,
      });
      continue;
    }

    const content = String(readResult.content ?? "");
    const extracted = parseStructuredTextDocument(filename, content);

    runTool("lookup_contract", { vendor: extracted.vendor });
    runTool("lookup_vendor_history", { vendor: extracted.vendor });

    const checkResult = runTool("check_anomalies", { document: extracted });
    const docFindings = ctx.findings.filter((f) => f.documentNumber === extracted.documentNumber);

    if (docFindings.length > 0) {
      const draft = buildDeterministicEmailDraft(ctx, extracted, docFindings);
      runTool("create_email_draft", {
        ...draft,
        vendor: extracted.vendor,
        documentNumber: extracted.documentNumber,
        relatedFindingIds: docFindings.map((f) => f.id),
      });
    }

    const isExactDuplicate = docFindings.some((f) => f.type === "duplicate_charge");
    if ((extracted.kind === "invoice" || extracted.kind === "credit_note") && !isExactDuplicate && checkResult.ok === true) {
      runTool("record_invoice", { documentNumber: extracted.documentNumber });
    }
  }

  const totalImpact = ctx.findings.reduce((sum, f) => sum + f.estimatedImpactUsd, 0);
  const flaggedFiles = new Set(ctx.findings.map((f) => f.sourceFile)).size;
  const scannedCount = ctx.extractedDocuments.length;
  const cleanCount = scannedCount - flaggedFiles;
  const skippedNote =
    ctx.skippedFiles.length > 0
      ? ` Skipped ${ctx.skippedFiles.length} binary file(s) requiring Gemini multimodal mode.`
      : "";

  return [
    `Scanned ${scannedCount} document(s): ${cleanCount} clean, ${flaggedFiles} flagged.${skippedNote}`,
    `Found ${ctx.findings.length} anomaly/deadline finding(s) representing $${totalImpact.toFixed(2)} in estimated exposure or annualized savings.`,
    `Generated ${ctx.emailDrafts.length} email draft(s) awaiting human approval (nothing was sent automatically).`,
  ].join(" ");
}

export async function runAuditAgent(opts: RunAgentOptions): Promise<AuditResult> {
  const ctx: AgentContext = {
    docsDir: opts.docsDir,
    asOfDate: opts.asOfDate,
    dryRun: opts.dryRun,
    agencyName: opts.agencyName,
    contactName: opts.contactName,
    contactEmail: opts.contactEmail,
    memory: opts.memory,
    extractedDocuments: [],
    findings: [],
    emailDrafts: [],
    skippedFiles: [],
    pendingAttachments: [],
  };

  const toolTrace: ToolTraceEntry[] = [];
  const summaryNote =
    opts.mode === "gemini"
      ? await runGeminiLoop(ctx, opts, toolTrace)
      : runMockLoop(ctx, toolTrace);

  const totalEstimatedLeakUsd =
    Math.round(ctx.findings.reduce((sum, f) => sum + f.estimatedImpactUsd, 0) * 100) / 100;

  return {
    runAt: new Date().toISOString(),
    asOfDate: opts.asOfDate,
    mode: opts.mode,
    model: opts.mode === "gemini" ? opts.model : "deterministic-mock",
    documentsScanned: ctx.extractedDocuments.length,
    skippedFiles: ctx.skippedFiles,
    extractedDocuments: ctx.extractedDocuments,
    findings: ctx.findings,
    emailDrafts: ctx.emailDrafts,
    totalEstimatedLeakUsd,
    toolTrace,
    summaryNote,
  };
}

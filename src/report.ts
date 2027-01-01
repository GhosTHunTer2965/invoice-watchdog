import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AnomalySeverity, AuditResult } from "./types.ts";

const SEVERITY_ORDER: Record<AnomalySeverity, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
};

function severityBadge(s: AnomalySeverity): string {
  switch (s) {
    case "critical":
      return "[CRITICAL]";
    case "high":
      return "[HIGH]    ";
    case "medium":
      return "[MEDIUM]  ";
    case "low":
      return "[LOW]     ";
  }
}

export function renderMarkdownReport(result: AuditResult): string {
  const sorted = [...result.findings].sort(
    (a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity],
  );

  const lines: string[] = [
    "# Invoice Watchdog — Audit Report",
    "",
    `- **Run time:** ${result.runAt}`,
    `- **As-of date:** ${result.asOfDate}`,
    `- **Mode / Model:** \`${result.mode}\` (\`${result.model}\`)`,
    `- **Documents scanned:** ${result.documentsScanned}`,
    ...(result.skippedFiles.length > 0
      ? [`- **Skipped binary files:** ${result.skippedFiles.length} (run with \`--mode gemini\` to extract PDFs/images)`]
      : []),
    `- **Findings:** ${result.findings.length}`,
    `- **Estimated exposure / annualized savings:** **$${result.totalEstimatedLeakUsd.toFixed(2)}**`,
    `- **Email drafts awaiting approval:** ${result.emailDrafts.length}`,
    "",
    "## Executive Summary",
    "",
    result.summaryNote,
    "",
  ];

  if (sorted.length === 0) {
    lines.push("## Findings", "", "No billing leaks or urgent renewal deadlines detected.");
  } else {
    lines.push("## Flagged Issues", "");
    for (const f of sorted) {
      lines.push(
        `### ${f.severity.toUpperCase()} — ${f.title}`,
        `- **ID:** \`${f.id}\``,
        `- **Type:** \`${f.type}\``,
        `- **Vendor / Doc:** ${f.vendor} — \`${f.documentNumber}\` (\`${f.sourceFile}\`)`,
        `- **Estimated impact:** $${f.estimatedImpactUsd.toFixed(2)}`,
        ...(f.deadlineDate ? [`- **Deadline:** ${f.deadlineDate}`] : []),
        `- **Summary:** ${f.summary}`,
        `- **Evidence:** ${f.evidence}`,
        `- **Recommended action:** ${f.recommendedAction}`,
        "",
      );
    }
  }

  if (result.emailDrafts.length > 0) {
    lines.push("## Email Drafts (Human Approval Required)", "");
    for (const draft of result.emailDrafts) {
      lines.push(
        `### ${draft.id} — ${draft.vendor} (\`${draft.documentNumber}\`)`,
        `- **Status:** \`${draft.status}\``,
        `- **To:** ${draft.to}`,
        `- **Subject:** ${draft.subject}`,
        `- **Findings:** ${draft.relatedFindingIds.join(", ")}`,
        "",
        "```text",
        draft.body,
        "```",
        "",
      );
    }
  }

  lines.push(
    "## Agent Tool Trace",
    "",
    "| Step | Tool | Preview |",
    "|------|------|---------|",
    ...result.toolTrace.map(
      (t) => `| ${t.step} | \`${t.toolName}\` | \`${t.resultPreview.replace(/\|/g, "\\|")}\` |`,
    ),
    "",
  );

  return lines.join("\n");
}

export function writeOutputs(outDir: string, result: AuditResult): {
  reportPath: string;
  jsonPath: string;
  draftsDir: string;
} {
  const draftsDir = join(outDir, "drafts");
  mkdirSync(draftsDir, { recursive: true });

  const reportPath = join(outDir, "audit-report.md");
  const jsonPath = join(outDir, "audit-result.json");

  writeFileSync(reportPath, renderMarkdownReport(result), "utf8");
  writeFileSync(jsonPath, JSON.stringify(result, null, 2) + "\n", "utf8");

  for (const draft of result.emailDrafts) {
    const safeName = `${draft.id}-${draft.vendor.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.txt`;
    const draftContent = [
      `STATUS: ${draft.status}`,
      `TO: ${draft.to}`,
      `SUBJECT: ${draft.subject}`,
      `RELATED_FINDINGS: ${draft.relatedFindingIds.join(", ")}`,
      "---",
      "",
      draft.body,
      "",
    ].join("\n");
    writeFileSync(join(draftsDir, safeName), draftContent, "utf8");
  }

  return { reportPath, jsonPath, draftsDir };
}

export function printTerminalSummary(result: AuditResult, paths: { reportPath: string; draftsDir: string }): void {
  const sorted = [...result.findings].sort(
    (a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity],
  );

  console.log("");
  console.log("========================================");
  console.log("  INVOICE WATCHDOG — AUDIT SUMMARY");
  console.log("========================================");
  console.log(`Mode:          ${result.mode} (${result.model})`);
  console.log(`As-of Date:    ${result.asOfDate}`);
  console.log(`Docs Scanned:  ${result.documentsScanned}`);
  if (result.skippedFiles.length > 0) {
    console.log(`Skipped PDFs:  ${result.skippedFiles.length} (needs --mode gemini)`);
  }
  console.log(`Findings:      ${result.findings.length}`);
  console.log(`Est. Savings:  $${result.totalEstimatedLeakUsd.toFixed(2)}`);
  console.log(`Email Drafts:  ${result.emailDrafts.length} (pending human approval)`);
  console.log("");

  if (sorted.length === 0) {
    console.log("All clear — no anomalies or urgent deadlines found.");
  } else {
    for (const f of sorted) {
      const impact = f.estimatedImpactUsd > 0 ? ` ($${f.estimatedImpactUsd.toFixed(2)})` : "";
      console.log(`${severityBadge(f.severity)} ${f.title}${impact}`);
      console.log(`           -> ${f.recommendedAction}`);
    }
  }

  console.log("");
  console.log(`Report saved:  ${paths.reportPath}`);
  console.log(`Drafts saved:  ${paths.draftsDir}`);
  console.log("");
}

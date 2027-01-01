import { resolve } from "node:path";
import { runAuditAgent } from "./agent.ts";
import { loadMemory } from "./memory.ts";
import type { AnomalyType } from "./types.ts";

interface ExpectedCase {
  sourceFile: string;
  expectedTypes: AnomalyType[];
  note: string;
}

const EVAL_AS_OF_DATE = "2026-12-20";

const EXPECTED_CASES: ExpectedCase[] = [
  { sourceFile: "01-figma-hike.txt", expectedTypes: ["price_increase"], note: "Figma +35% vs contract" },
  { sourceFile: "02-vercel-dup.txt", expectedTypes: ["duplicate_charge"], note: "Same billing period duplicate" },
  { sourceFile: "03-slack-renewal.txt", expectedTypes: ["auto_renewal_deadline"], note: "Cancel deadline in 6 days" },
  { sourceFile: "04-maya-overage.txt", expectedTypes: ["rate_overage", "missing_po"], note: "Contractor rate overage + missing PO" },
  { sourceFile: "05-linear-clean.txt", expectedTypes: [], note: "Clean recurring USD invoice" },
  { sourceFile: "06-aws-rule-ignored.txt", expectedTypes: [], note: "AWS +18% ignored by custom <20% rule" },
  { sourceFile: "07-stripe-10day-dup.txt", expectedTypes: ["duplicate_charge"], note: "Duplicate within 10 days without billingPeriod" },
  { sourceFile: "08-credit-note-clean.txt", expectedTypes: [], note: "Credit note refund must not trigger false positives" },
  { sourceFile: "09-blurry-low-conf.txt", expectedTypes: ["low_confidence"], note: "Low extraction confidence (<0.80)" },
  { sourceFile: "10-zoho-missing-gst.txt", expectedTypes: ["missing_tax_id"], note: "Missing required GSTIN" },
  { sourceFile: "11-zoho-tax-mismatch.txt", expectedTypes: ["tax_mismatch"], note: "28% tax charged vs 18% expected" },
  { sourceFile: "12-overdue-inv.txt", expectedTypes: ["overdue_invoice"], note: "Past due date" },
  { sourceFile: "13-missed-renewal.txt", expectedTypes: ["auto_renewal_deadline"], note: "Missed cancellation notice window" },
  { sourceFile: "14-far-renewal-clean.txt", expectedTypes: [], note: "Renewal >21 days out should not alert yet" },
  { sourceFile: "15-eur-clean.txt", expectedTypes: [], note: "Clean EUR invoice matching EUR contract" },
  { sourceFile: "16-gbp-hike.txt", expectedTypes: ["price_increase"], note: "GBP +30% price hike" },
  { sourceFile: "17-liam-po-rule.txt", expectedTypes: [], note: "Missing PO ignored by vendor rule" },
  { sourceFile: "18-due-soon-dispute.txt", expectedTypes: ["price_increase", "due_soon"], note: "Disputed invoice due in 3 days" },
  { sourceFile: "19-zoho-clean-inr.txt", expectedTypes: [], note: "Clean INR invoice with valid GSTIN and 18% GST" },
  { sourceFile: "20-aws-big-hike.txt", expectedTypes: ["price_increase"], note: "AWS +45% exceeds custom 20% tolerance rule" },
];

async function runEval(): Promise<void> {
  const rootDir = process.cwd();
  const memory = loadMemory(resolve(rootDir, "eval-fixtures/history.json"));

  const result = await runAuditAgent({
    docsDir: resolve(rootDir, "eval-fixtures"),
    asOfDate: EVAL_AS_OF_DATE,
    mode: "mock",
    model: "deterministic-mock",
    dryRun: true,
    agencyName: memory.agencyName,
    contactName: "Eval Runner",
    contactEmail: "eval@northstardigital.example",
    memory,
  });

  let tp = 0;
  let fp = 0;
  let fn = 0;
  let passedFiles = 0;

  console.log("");
  console.log("========================================");
  console.log("  INVOICE WATCHDOG — 20-CASE EVAL SUITE");
  console.log("========================================");
  console.log(`Fixed as-of date: ${EVAL_AS_OF_DATE}`);
  console.log("");

  for (const tc of EXPECTED_CASES) {
    const actualTypes = result.findings
      .filter((f) => f.sourceFile === tc.sourceFile)
      .map((f) => f.type)
      .sort();
    const expectedSorted = [...tc.expectedTypes].sort();

    const expectedSet = new Set(expectedSorted);
    const actualSet = new Set(actualTypes);

    for (const a of actualSet) {
      if (expectedSet.has(a)) tp++;
      else fp++;
    }
    for (const e of expectedSet) {
      if (!actualSet.has(e)) fn++;
    }

    const exactMatch =
      expectedSorted.length === actualTypes.length &&
      expectedSorted.every((v, i) => v === actualTypes[i]);

    if (exactMatch) passedFiles++;

    const status = exactMatch ? "PASS" : "FAIL";
    console.log(`[${status}] ${tc.sourceFile} -> [${actualTypes.join(", ") || "none"}]`);
    if (!exactMatch) {
      console.log(`       expected: [${expectedSorted.join(", ") || "none"}] (${tc.note})`);
    }
  }

  const precision = tp + fp === 0 ? 1 : tp / (tp + fp);
  const recall = tp + fn === 0 ? 1 : tp / (tp + fn);
  const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);

  console.log("");
  console.log(`Case accuracy: ${passedFiles}/${EXPECTED_CASES.length}`);
  console.log(`TP=${tp} FP=${fp} FN=${fn}`);
  console.log(`Precision:     ${(precision * 100).toFixed(1)}%`);
  console.log(`Recall:        ${(recall * 100).toFixed(1)}%`);
  console.log(`F1 Score:      ${(f1 * 100).toFixed(1)}%`);
  console.log(`Est. savings:  $${result.totalEstimatedLeakUsd.toFixed(2)}`);
  console.log("");

  if (passedFiles !== EXPECTED_CASES.length) {
    process.exit(1);
  }
}

runEval().catch((err) => {
  console.error("Eval failed:", err);
  process.exit(1);
});

import { findContract, findVendorHistory, findVendorRule } from "./memory.ts";
import { convertToUsd } from "./types.ts";
import type { AnomalyFinding, ExtractedDocument, MemoryStore } from "./types.ts";

export function daysBetween(fromIso: string, toIso: string): number {
  const a = new Date(`${fromIso}T00:00:00Z`).getTime();
  const b = new Date(`${toIso}T00:00:00Z`).getTime();
  return Math.round((b - a) / 86_400_000);
}

export function addDays(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function roundMoney(n: number): number {
  return Math.round(n * 100) / 100;
}

function average(nums: number[]): number {
  if (nums.length === 0) return 0;
  return nums.reduce((sum, x) => sum + x, 0) / nums.length;
}

function makeId(prefix: string, docNumber: string, seq: number): string {
  const slug = docNumber.replace(/[^a-zA-Z0-9]+/g, "-").toUpperCase();
  return `${prefix}-${slug}-${seq}`;
}

export function detectAnomalies(
  doc: ExtractedDocument,
  memory: MemoryStore,
  asOfDate: string,
): AnomalyFinding[] {
  const findings: AnomalyFinding[] = [];
  const contract = findContract(memory, doc.vendor);
  const rule = findVendorRule(memory, doc.vendor);
  const history = findVendorHistory(memory, doc.vendor).filter(
    (h) => h.kind !== "credit_note" && h.amount >= 0,
  );
  let seq = 1;

  const push = (
    finding: Omit<AnomalyFinding, "id" | "currency" | "estimatedImpactUsd"> & {
      estimatedImpactNative: number;
    },
  ) => {
    const native = roundMoney(Math.abs(finding.estimatedImpactNative));
    findings.push({
      id: makeId(finding.type.slice(0, 3).toUpperCase(), doc.documentNumber, seq++),
      currency: doc.currency,
      estimatedImpactUsd: convertToUsd(native, doc.currency),
      ...finding,
      estimatedImpactNative: native,
    });
  };

  // 0. Low-confidence extraction warning (useful for blurry scans / handwritten receipts)
  if (doc.confidence !== undefined && doc.confidence < 0.8) {
    push({
      type: "low_confidence",
      severity: "medium",
      vendor: doc.vendor,
      documentNumber: doc.documentNumber,
      sourceFile: doc.sourceFile,
      title: `Low extraction confidence (${Math.round(doc.confidence * 100)}%) for ${doc.vendor}`,
      summary: `Extracted fields for ${doc.documentNumber} scored ${Math.round(doc.confidence * 100)}% confidence. Visually verify totals and dates before approving.`,
      estimatedImpactNative: 0,
      evidence: `confidence=${doc.confidence.toFixed(2)} (< 0.80 threshold).`,
      recommendedAction: "Open side-by-side document preview to verify the invoice total, date, and vendor details.",
      confidence: doc.confidence,
    });
  }

  // Credit notes / refunds are valid offset entries — don't flag them as duplicates or price hikes.
  if (doc.kind === "credit_note") {
    return findings;
  }

  if (doc.kind === "invoice") {
    // 1. Duplicate charge detection (same vendor + same billing period or exact same amount within 10 days)
    const exactPeriodDup = history.find(
      (prev) =>
        prev.documentNumber !== doc.documentNumber &&
        prev.currency.toUpperCase() === doc.currency.toUpperCase() &&
        doc.billingPeriod &&
        prev.billingPeriod === doc.billingPeriod &&
        Math.abs(prev.amount - doc.amount) < 0.01,
    );

    const nearbyAmountDup = !exactPeriodDup
      ? history.find(
          (prev) =>
            prev.documentNumber !== doc.documentNumber &&
            prev.currency.toUpperCase() === doc.currency.toUpperCase() &&
            Math.abs(prev.amount - doc.amount) < 0.01 &&
            Math.abs(daysBetween(prev.issueDate, doc.issueDate)) <= 10,
        )
      : undefined;

    const dup = exactPeriodDup ?? nearbyAmountDup;
    if (dup) {
      push({
        type: "duplicate_charge",
        severity: "critical",
        vendor: doc.vendor,
        documentNumber: doc.documentNumber,
        sourceFile: doc.sourceFile,
        title: `Duplicate charge detected for ${doc.vendor}`,
        summary: `Invoice ${doc.documentNumber} (${doc.currency} ${doc.amount.toFixed(2)}) matches prior invoice ${dup.documentNumber} (${dup.currency} ${dup.amount.toFixed(2)}) for ${dup.billingPeriod ?? dup.issueDate}.`,
        estimatedImpactNative: doc.amount,
        evidence: exactPeriodDup
          ? `Both invoices bill the same period (${doc.billingPeriod}) for the exact same amount.`
          : `Both invoices were issued within 10 days (${dup.issueDate} and ${doc.issueDate}) for the exact same amount.`,
        recommendedAction: "Hold payment and send a dispute/refund request referencing both invoice numbers.",
      });
    }

    // 2. Price increase vs. agreed monthly contract or historical baseline (multi-currency safe)
    const sameCurrencyHistory = history.filter(
      (h) => h.currency.toUpperCase() === doc.currency.toUpperCase(),
    );
    const agreedBase =
      contract?.agreedMonthlyAmount !== undefined &&
      contract.currency.toUpperCase() === doc.currency.toUpperCase()
        ? contract.agreedMonthlyAmount
        : undefined;
    const historicalBase =
      sameCurrencyHistory.length > 0
        ? average(sameCurrencyHistory.slice(0, 3).map((h) => h.amount))
        : undefined;
    const baseline = agreedBase ?? historicalBase;
    const minIncreasePct = Math.max(12, rule?.ignorePriceIncreaseUnderPct ?? 0);

    if (baseline && baseline > 0 && !dup) {
      const diff = doc.amount - baseline;
      const pct = (diff / baseline) * 100;
      const minAbsUsd = 15;
      const diffUsd = convertToUsd(diff, doc.currency);

      if (pct >= minIncreasePct && diffUsd >= minAbsUsd) {
        const annualImpact =
          contract?.category === "contractor" ? roundMoney(diff) : roundMoney(diff * 12);
        push({
          type: "price_increase",
          severity: pct >= 25 ? "high" : "medium",
          vendor: doc.vendor,
          documentNumber: doc.documentNumber,
          sourceFile: doc.sourceFile,
          title: `${pct.toFixed(0)}% price jump from ${doc.vendor}`,
          summary: `Billed ${doc.currency} ${doc.amount.toFixed(2)} vs. baseline ${doc.currency} ${baseline.toFixed(2)} (+${doc.currency} ${diff.toFixed(2)}).`,
          estimatedImpactNative: annualImpact,
          evidence: agreedBase
            ? `Active contract sets monthly fee at ${doc.currency} ${agreedBase.toFixed(2)}.`
            : `Last ${Math.min(sameCurrencyHistory.length, 3)} invoices averaged ${doc.currency} ${baseline.toFixed(2)}.`,
          recommendedAction: "Verify whether seat count or plan tier changed; request an itemized breakdown or revert to contracted pricing.",
        });
      }
    }

    // 3. Contractor hourly rate overage vs. contract
    if (
      contract?.agreedHourlyRate !== undefined &&
      contract.currency.toUpperCase() === doc.currency.toUpperCase() &&
      doc.hourlyRate !== undefined &&
      doc.hourlyRate > contract.agreedHourlyRate + 0.01
    ) {
      const hourQty = doc.lineItems
        .filter((li) => (li.unit ?? "").toLowerCase().includes("hour"))
        .reduce((sum, li) => sum + li.quantity, 0);
      const inferredHours = hourQty > 0 ? hourQty : doc.amount / doc.hourlyRate;
      const overagePerHour = doc.hourlyRate - contract.agreedHourlyRate;
      const totalOverage = roundMoney(overagePerHour * inferredHours);

      push({
        type: "rate_overage",
        severity: "high",
        vendor: doc.vendor,
        documentNumber: doc.documentNumber,
        sourceFile: doc.sourceFile,
        title: `Hourly rate overage from ${doc.vendor}`,
        summary: `Invoice bills ${doc.currency} ${doc.hourlyRate.toFixed(2)}/hr, above contracted rate of ${doc.currency} ${contract.agreedHourlyRate.toFixed(2)}/hr (+${doc.currency} ${overagePerHour.toFixed(2)}/hr).`,
        estimatedImpactNative: totalOverage,
        evidence: `Across ~${roundMoney(inferredHours)} billed hours, overage equals ${doc.currency} ${totalOverage.toFixed(2)}.`,
        recommendedAction: "Ask the vendor to reissue the invoice at the contracted hourly rate or attach an approved rate-change addendum.",
      });
    }

    // 4. Missing PO number when contract requires one (respects custom ignore rule)
    if (contract?.requiresPo && !doc.poNumber && !rule?.ignoreMissingPo) {
      push({
        type: "missing_po",
        severity: "low",
        vendor: doc.vendor,
        documentNumber: doc.documentNumber,
        sourceFile: doc.sourceFile,
        title: `Missing PO number on ${doc.vendor} invoice`,
        summary: `Contract requires a PO reference on invoices from ${doc.vendor}, but ${doc.documentNumber} has none.`,
        estimatedImpactNative: 0,
        evidence: `Contract policy: requiresPo=true. Extracted poNumber: empty.`,
        recommendedAction: "Request an updated invoice containing the approved PO number before releasing payment.",
      });
    }

    // 5. Tax / GST / VAT checks (respects custom ignoreTaxChecks rule)
    if (!rule?.ignoreTaxChecks) {
      if (contract?.requiresTaxId && !doc.taxId) {
        push({
          type: "missing_tax_id",
          severity: "medium",
          vendor: doc.vendor,
          documentNumber: doc.documentNumber,
          sourceFile: doc.sourceFile,
          title: `Missing Tax / GST / VAT ID on ${doc.vendor} invoice`,
          summary: `Contract expects a valid Tax/GST/VAT registration number on ${doc.vendor} invoices, but ${doc.documentNumber} omits it.`,
          estimatedImpactNative: doc.taxAmount ?? 0,
          evidence: `requiresTaxId=true; extracted taxId is empty.`,
          recommendedAction: "Request a compliant tax invoice showing the vendor's GSTIN/VAT ID before claiming input tax credit.",
        });
      }

      if (
        contract?.expectedTaxRatePct !== undefined &&
        doc.subtotal !== undefined &&
        doc.subtotal > 0 &&
        doc.taxAmount !== undefined
      ) {
        const expectedTax = roundMoney((doc.subtotal * contract.expectedTaxRatePct) / 100);
        const diff = doc.taxAmount - expectedTax;
        if (Math.abs(diff) > Math.max(2, expectedTax * 0.05)) {
          const actualPct = (doc.taxAmount / doc.subtotal) * 100;
          push({
            type: "tax_mismatch",
            severity: Math.abs(diff) > 25 ? "high" : "medium",
            vendor: doc.vendor,
            documentNumber: doc.documentNumber,
            sourceFile: doc.sourceFile,
            title: `Tax rate mismatch on ${doc.vendor} invoice (${actualPct.toFixed(1)}% vs ${contract.expectedTaxRatePct}%)`,
            summary: `Charged ${doc.currency} ${doc.taxAmount.toFixed(2)} tax on subtotal ${doc.currency} ${doc.subtotal.toFixed(2)} (expected ${doc.currency} ${expectedTax.toFixed(2)} at ${contract.expectedTaxRatePct}%).`,
            estimatedImpactNative: Math.max(0, diff),
            evidence: `actualTax=${doc.taxAmount.toFixed(2)}, expectedTax=${expectedTax.toFixed(2)}, variance=${diff.toFixed(2)}.`,
            recommendedAction: "Ask the vendor to confirm the applicable GST/VAT rate and reissue if overcharged.",
          });
        }
      }
    }

    // 6. Overdue or due soon
    if (doc.dueDate) {
      const daysUntilDue = daysBetween(asOfDate, doc.dueDate);
      if (daysUntilDue < 0) {
        push({
          type: "overdue_invoice",
          severity: "medium",
          vendor: doc.vendor,
          documentNumber: doc.documentNumber,
          sourceFile: doc.sourceFile,
          title: `Invoice overdue by ${Math.abs(daysUntilDue)} day(s)`,
          summary: `${doc.vendor} invoice ${doc.documentNumber} for ${doc.currency} ${doc.amount.toFixed(2)} was due on ${doc.dueDate}.`,
          estimatedImpactNative: 0,
          evidence: `As-of date ${asOfDate} is past due date ${doc.dueDate}.`,
          recommendedAction: "Confirm payment status immediately to avoid late fees or service interruption.",
          deadlineDate: doc.dueDate,
        });
      } else if (daysUntilDue <= 5 && findings.some((f) => f.severity === "high" || f.severity === "critical")) {
        push({
          type: "due_soon",
          severity: "medium",
          vendor: doc.vendor,
          documentNumber: doc.documentNumber,
          sourceFile: doc.sourceFile,
          title: `Disputed invoice due in ${daysUntilDue} day(s)`,
          summary: `${doc.vendor} invoice ${doc.documentNumber} is due on ${doc.dueDate} while billing issues remain open.`,
          estimatedImpactNative: 0,
          evidence: `Payment due soon (${doc.dueDate}) with unresolved findings.`,
          recommendedAction: "Send the dispute email today so the vendor pauses auto-collection or late fees.",
          deadlineDate: doc.dueDate,
        });
      }
    }
  }

  // 7. Contract auto-renewal notice window
  const renewalDate = doc.renewalDate ?? contract?.renewalDate;
  const noticeDays = doc.noticeDays ?? contract?.noticeDays ?? 0;
  const autoRenew = doc.autoRenew ?? contract?.autoRenew ?? false;

  if (doc.kind === "contract" && autoRenew && renewalDate) {
    const cancelByDate = addDays(renewalDate, -noticeDays);
    const daysToCancel = daysBetween(asOfDate, cancelByDate);
    const daysToRenew = daysBetween(asOfDate, renewalDate);

    if (daysToRenew >= 0 && daysToCancel <= 21) {
      const renewalCost = doc.amount || contract?.agreedAnnualAmount || 0;
      push({
        type: "auto_renewal_deadline",
        severity: daysToCancel <= 7 ? "critical" : "high",
        vendor: doc.vendor,
        documentNumber: doc.documentNumber,
        sourceFile: doc.sourceFile,
        title:
          daysToCancel < 0
            ? `Cancellation notice window missed for ${doc.vendor}`
            : `Auto-renewal cancellation deadline in ${daysToCancel} day(s)`,
        summary: `${doc.vendor} auto-renews for ${doc.currency} ${renewalCost.toFixed(2)} on ${renewalDate}. Written notice (${noticeDays} days) is due by ${cancelByDate}.`,
        estimatedImpactNative: renewalCost,
        evidence: `asOfDate=${asOfDate}, renewalDate=${renewalDate}, noticeDays=${noticeDays}, cancelBy=${cancelByDate}.`,
        recommendedAction: "Confirm team seat usage immediately; send non-renewal notice or renegotiate before the notice deadline.",
        deadlineDate: cancelByDate,
      });
    }
  }

  return findings;
}

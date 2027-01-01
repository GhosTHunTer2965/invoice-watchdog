import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { convertToUsd } from "./types.ts";
import type {
  ContractRecord,
  ExtractedDocument,
  HistoryInvoiceRecord,
  MemoryStore,
  VendorRule,
} from "./types.ts";

export function normalizeVendor(name: string): string {
  return name
    .toLowerCase()
    .replace(/\b(inc|llc|ltd|corp|co|pbc|gmbh|studio|pvt)\b\.?/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function loadMemory(historyPath: string): MemoryStore {
  if (!existsSync(historyPath)) {
    return {
      agencyName: process.env.AGENCY_NAME || "Northstar Digital Studio",
      contracts: [],
      invoices: [],
      rules: [],
    };
  }
  const raw = readFileSync(historyPath, "utf8");
  const parsed = JSON.parse(raw) as Partial<MemoryStore>;
  return {
    agencyName: parsed.agencyName || process.env.AGENCY_NAME || "Northstar Digital Studio",
    contracts: Array.isArray(parsed.contracts) ? parsed.contracts : [],
    invoices: Array.isArray(parsed.invoices) ? parsed.invoices : [],
    rules: Array.isArray(parsed.rules) ? parsed.rules : [],
  };
}

export function saveMemory(historyPath: string, memory: MemoryStore): void {
  mkdirSync(dirname(historyPath), { recursive: true });
  writeFileSync(historyPath, JSON.stringify(memory, null, 2) + "\n", "utf8");
}

export function findContract(memory: MemoryStore, vendorName: string): ContractRecord | undefined {
  const target = normalizeVendor(vendorName);
  return memory.contracts.find((c) => {
    const candidate = normalizeVendor(c.vendor);
    return candidate === target || candidate.includes(target) || target.includes(candidate);
  });
}

export function findVendorRule(memory: MemoryStore, vendorName: string): VendorRule | undefined {
  const target = normalizeVendor(vendorName);
  return (memory.rules || []).find((r) => {
    const candidate = normalizeVendor(r.vendor);
    return candidate === target || candidate.includes(target) || target.includes(candidate);
  });
}

export function upsertVendorRule(memory: MemoryStore, rule: VendorRule): void {
  if (!Array.isArray(memory.rules)) memory.rules = [];
  const idx = memory.rules.findIndex(
    (r) => normalizeVendor(r.vendor) === normalizeVendor(rule.vendor),
  );
  if (idx >= 0) memory.rules[idx] = { ...memory.rules[idx], ...rule };
  else memory.rules.push(rule);
}

export function deleteVendorRule(memory: MemoryStore, vendorName: string): boolean {
  if (!Array.isArray(memory.rules)) return false;
  const before = memory.rules.length;
  memory.rules = memory.rules.filter(
    (r) => normalizeVendor(r.vendor) !== normalizeVendor(vendorName),
  );
  return memory.rules.length < before;
}

export function findVendorHistory(
  memory: MemoryStore,
  vendorName: string,
): HistoryInvoiceRecord[] {
  const target = normalizeVendor(vendorName);
  return memory.invoices
    .filter((inv) => {
      const candidate = normalizeVendor(inv.vendor);
      return candidate === target || candidate.includes(target) || target.includes(candidate);
    })
    .sort((a, b) => b.issueDate.localeCompare(a.issueDate));
}

export function recordInvoiceInMemory(
  memory: MemoryStore,
  doc: ExtractedDocument,
): { recorded: boolean; reason: string } {
  if (doc.kind === "contract") {
    return { recorded: false, reason: "Contracts are not added to invoice history." };
  }

  const exists = memory.invoices.some(
    (inv) =>
      inv.documentNumber.toLowerCase() === doc.documentNumber.toLowerCase() &&
      normalizeVendor(inv.vendor) === normalizeVendor(doc.vendor),
  );

  if (exists) {
    return { recorded: false, reason: `Document ${doc.documentNumber} already exists in history.` };
  }

  const signedAmount = doc.kind === "credit_note" && doc.amount > 0 ? -doc.amount : doc.amount;

  memory.invoices.push({
    documentNumber: doc.documentNumber,
    vendor: doc.vendor,
    amount: signedAmount,
    currency: doc.currency,
    amountUsd: convertToUsd(signedAmount, doc.currency),
    issueDate: doc.issueDate,
    kind: doc.kind,
    ...(doc.billingPeriod ? { billingPeriod: doc.billingPeriod } : {}),
    ...(doc.hourlyRate !== undefined ? { hourlyRate: doc.hourlyRate } : {}),
    sourceFile: doc.sourceFile,
  });

  return { recorded: true, reason: `Recorded ${doc.vendor} ${doc.documentNumber}.` };
}

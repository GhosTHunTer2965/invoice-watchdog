import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { runAuditAgent } from "./agent.ts";
import { loadMemory, saveMemory } from "./memory.ts";
import { printTerminalSummary, writeOutputs } from "./report.ts";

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

function getFlag(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return undefined;
}

async function main(): Promise<void> {
  const rootDir = process.cwd();
  loadDotEnv(resolve(rootDir, ".env"));

  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const asJson = args.includes("--json");
  const docsDir = resolve(rootDir, getFlag(args, "--dir") ?? "sample-docs");
  const historyPath = resolve(rootDir, getFlag(args, "--history") ?? "data/history.json");
  const outDir = resolve(rootDir, getFlag(args, "--out") ?? "output");
  const asOfDate = getFlag(args, "--as-of") ?? new Date().toISOString().slice(0, 10);

  const apiKey = process.env.GEMINI_API_KEY;
  const requestedMode = getFlag(args, "--mode");
  const mode: "gemini" | "mock" =
    requestedMode === "gemini"
      ? "gemini"
      : requestedMode === "mock"
        ? "mock"
        : apiKey
          ? "gemini"
          : "mock";

  if (requestedMode === "gemini" && !apiKey) {
    console.error("Error: --mode gemini requires GEMINI_API_KEY in .env or environment.");
    process.exit(1);
  }

  const memory = loadMemory(historyPath);
  const result = await runAuditAgent({
    docsDir,
    asOfDate,
    mode,
    model: process.env.GEMINI_MODEL || "gemini-2.5-flash",
    apiKey,
    dryRun,
    agencyName: process.env.AGENCY_NAME || memory.agencyName,
    contactName: process.env.AGENCY_CONTACT_NAME || "Alex Patel",
    contactEmail: process.env.AGENCY_CONTACT_EMAIL || "finance@northstardigital.example",
    memory,
  });

  if (!dryRun) {
    saveMemory(historyPath, memory);
  }

  if (asJson) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  const paths = writeOutputs(outDir, result);
  printTerminalSummary(result, paths);
}

main().catch((err) => {
  console.error("Invoice Watchdog failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});

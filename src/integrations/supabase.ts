import type { AuditResult, MemoryStore } from "../types.ts";

export interface SupabaseSyncStatus {
  configured: boolean;
  url?: string;
  agencyId: string;
}

export function getSupabaseStatus(): SupabaseSyncStatus {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  return {
    configured: Boolean(url && key),
    ...(url ? { url } : {}),
    agencyId: process.env.SUPABASE_AGENCY_ID || "default-agency",
  };
}

/**
 * Zero-dependency Supabase PostgREST sync adapter.
 * Run supabase/schema.sql in your Supabase project, then set SUPABASE_URL,
 * SUPABASE_SERVICE_ROLE_KEY, and SUPABASE_AGENCY_ID in .env.
 */
export async function pushAuditToSupabase(
  audit: AuditResult,
  memory: MemoryStore,
): Promise<{ synced: boolean; message: string }> {
  const url = process.env.SUPABASE_URL?.replace(/\/$/, "");
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const agencyId = process.env.SUPABASE_AGENCY_ID || "default-agency";

  if (!url || !key) {
    return {
      synced: false,
      message: "Supabase credentials not set (SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY). Using local JSON storage.",
    };
  }

  const headers = {
    "Content-Type": "application/json",
    apikey: key,
    Authorization: `Bearer ${key}`,
    Prefer: "resolution=merge-duplicates,return=minimal",
  };

  // Upsert agency run record
  const runRes = await fetch(`${url}/rest/v1/watchdog_audit_runs`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      agency_id: agencyId,
      run_at: audit.runAt,
      as_of_date: audit.asOfDate,
      mode: audit.mode,
      model: audit.model,
      documents_scanned: audit.documentsScanned,
      finding_count: audit.findings.length,
      total_estimated_leak_usd: audit.totalEstimatedLeakUsd,
      summary_note: audit.summaryNote,
    }),
  });

  if (!runRes.ok) {
    return {
      synced: false,
      message: `Supabase audit_runs sync failed (${runRes.status}): ${await runRes.text()}`,
    };
  }

  if (audit.findings.length > 0) {
    const fRes = await fetch(`${url}/rest/v1/watchdog_findings`, {
      method: "POST",
      headers,
      body: JSON.stringify(
        audit.findings.map((f) => ({
          id: `${agencyId}:${f.id}`,
          agency_id: agencyId,
          type: f.type,
          severity: f.severity,
          vendor: f.vendor,
          document_number: f.documentNumber,
          source_file: f.sourceFile,
          currency: f.currency,
          estimated_impact_native: f.estimatedImpactNative,
          estimated_impact_usd: f.estimatedImpactUsd,
          title: f.title,
          summary: f.summary,
          evidence: f.evidence,
          recommended_action: f.recommendedAction,
          deadline_date: f.deadlineDate ?? null,
        })),
      ),
    });
    if (!fRes.ok) {
      return {
        synced: false,
        message: `Supabase findings sync failed (${fRes.status}): ${await fRes.text()}`,
      };
    }
  }

  if (memory.contracts.length > 0) {
    await fetch(`${url}/rest/v1/watchdog_vendor_contracts`, {
      method: "POST",
      headers,
      body: JSON.stringify(
        memory.contracts.map((c) => ({
          agency_id: agencyId,
          vendor: c.vendor,
          vendor_email: c.vendorEmail,
          category: c.category,
          currency: c.currency,
          agreed_monthly_amount: c.agreedMonthlyAmount ?? null,
          agreed_annual_amount: c.agreedAnnualAmount ?? null,
          agreed_hourly_rate: c.agreedHourlyRate ?? null,
          requires_po: c.requiresPo,
          requires_tax_id: c.requiresTaxId ?? false,
          expected_tax_rate_pct: c.expectedTaxRatePct ?? null,
          auto_renew: c.autoRenew,
          notice_days: c.noticeDays ?? null,
          renewal_date: c.renewalDate ?? null,
          notes: c.notes ?? null,
        })),
      ),
    });
  }

  return {
    synced: true,
    message: `Synced audit run and ${audit.findings.length} finding(s) to Supabase.`,
  };
}

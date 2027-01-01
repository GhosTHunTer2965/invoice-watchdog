# Invoice Watchdog (v2 — SaaS-Ready Edition)

[![CI](https://github.com/GhosTHunTer2965/invoice-watchdog/actions/workflows/ci.yml/badge.svg)](https://github.com/GhosTHunTer2965/invoice-watchdog/actions/workflows/ci.yml)

An AI agent that audits freelancer & small digital agency invoices and vendor contracts to catch **billing leaks before money leaves the bank** — duplicate charges, silent SaaS price hikes, contractor rate overages, missing POs, GST/VAT mismatches, overdue bills, and upcoming auto-renewal deadlines.

It drafts polite, factual dispute/non-renewal emails for **human approval** (it never sends emails automatically).

## What’s included
- **Multimodal Gemini Agent Loop ([`src/agent.ts`](src/agent.ts)):** Reads `.txt`, `.md`, `.csv`, `.json`, `.pdf`, `.png`, `.jpg`, `.jpeg`, `.webp` using Gemini function calling (`gemini-2.5-flash`) + native `inlineData` attachments, or runs deterministically offline in `--mode mock`.
- **Deterministic Rules & Math ([`src/checks.ts`](src/checks.ts)):** Multi-currency FX normalization (`USD`, `EUR`, `GBP`, `INR`, `AED`, `CAD`, `AUD`), tax/GST/VAT validation, credit note handling, confidence warnings, and per-vendor custom tolerance rules.
- **SaaS Approval Dashboard ([`src/server.ts`](src/server.ts) + [`src/dashboard.html`](src/dashboard.html)):**
  - Side-by-side **PDF / Image / Text Preview** next to extracted JSON and flagged issues
  - **Analytics & Renewals** tab with Spend by Vendor, Monthly Trend charts, and Auto-Renewal Calendar
  - **Human-in-the-loop** Finding Approvals, Inline Email Draft Editor, and one-click `mailto:` launch
  - **Custom Vendor Rules** feedback loop (*"Ignore hikes <15% for this vendor"*)
  - **Accounting CSV Export** (`Findings CSV` and `Invoices CSV`)
- **Production Integrations ([`src/integrations/`](src/integrations/) & [`supabase/schema.sql`](supabase/schema.sql)):**
  - Slack / Discord / generic webhook alerts (`notify.ts`)
  - Gmail REST API attachment auto-ingestion (`gmail.ts`)
  - Multi-tenant Supabase Postgres schema with Row Level Security + sync adapter (`supabase.ts`)
- **20-Case Eval Benchmark ([`src/eval.ts`](src/eval.ts) + [`eval-fixtures/`](eval-fixtures/)):** Measures precision, recall, and F1 across duplicates, hikes, credit notes, multi-currency, tax checks, custom rules, and low-confidence scans.

## Quick start

```powershell
cd invoice-watchdog
npm run dashboard
# Open http://127.0.0.1:4173
```

Run the 20-case evaluation suite:

```powershell
npm run eval
```

## Connecting live services (optional)
1. Copy `.env.example` to `.env`:
   - `GEMINI_API_KEY` — enables native multimodal PDF/image extraction (`--mode gemini`).
   - `WEBHOOK_URL` — enables live Slack/Discord alerts (`npm run notify` or from the **Integrations** tab).
   - `GMAIL_ACCESS_TOKEN` — enables `npm run gmail-sync` or **Sync Gmail Now** in the dashboard.
   - `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY` — run [`supabase/schema.sql`](supabase/schema.sql) in your Supabase SQL Editor, then click **Sync to Supabase** in the dashboard.

## Deploying live (Render / Railway / Docker)
Setting `DASHBOARD_PASSWORD` automatically enables an **HMAC-SHA256 signed `HttpOnly` session cookie login gate** protecting all `/api/*` endpoints:
- **Render:** Connect this repo on Render — [`render.yaml`](render.yaml) auto-generates `DASHBOARD_PASSWORD` and `AUTH_SECRET` and binds `0.0.0.0`.
- **Docker:** `docker build -t invoice-watchdog . && docker run -p 4173:4173 -e DASHBOARD_PASSWORD=yourpass invoice-watchdog`
- **CI:** Every push to `main` runs `npm run eval`, `npm run dry-run`, and dashboard JS validation via [`.github/workflows/ci.yml`](.github/workflows/ci.yml).

## Spinning out into its own GitHub repository
To showcase Invoice Watchdog as a standalone portfolio project or SaaS repo (separate from SahiRaah), copy `invoice-watchdog/` to its own folder and initialize Git:

```powershell
Copy-Item -Recurse .\invoice-watchdog C:\Users\User\Desktop\invoice-watchdog
Set-Location C:\Users\User\Desktop\invoice-watchdog
git init
git add .
git commit -m "feat: initial Invoice Watchdog v2"
```

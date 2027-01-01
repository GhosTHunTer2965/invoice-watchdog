-- Invoice Watchdog — Multi-Tenant Supabase Postgres Schema
-- Run this in your Supabase SQL Editor when moving from local JSON storage to cloud SaaS.

create table if not exists public.watchdog_agencies (
  id text primary key,
  name text not null,
  owner_user_id uuid references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);

create table if not exists public.watchdog_vendor_contracts (
  agency_id text not null references public.watchdog_agencies(id) on delete cascade,
  vendor text not null,
  vendor_email text not null,
  category text not null check (category in ('saas', 'contractor', 'cloud', 'retainer')),
  currency text not null default 'USD',
  agreed_monthly_amount numeric,
  agreed_annual_amount numeric,
  agreed_hourly_rate numeric,
  requires_po boolean not null default false,
  requires_tax_id boolean not null default false,
  expected_tax_rate_pct numeric,
  auto_renew boolean not null default false,
  notice_days integer,
  renewal_date date,
  notes text,
  updated_at timestamptz not null default now(),
  primary key (agency_id, vendor)
);

create table if not exists public.watchdog_vendor_rules (
  agency_id text not null references public.watchdog_agencies(id) on delete cascade,
  vendor text not null,
  ignore_price_increase_under_pct numeric,
  ignore_missing_po boolean not null default false,
  ignore_tax_checks boolean not null default false,
  auto_approve_under_usd numeric,
  note text,
  updated_at timestamptz not null default now(),
  primary key (agency_id, vendor)
);

create table if not exists public.watchdog_invoice_history (
  id uuid primary key default gen_random_uuid(),
  agency_id text not null references public.watchdog_agencies(id) on delete cascade,
  document_number text not null,
  vendor text not null,
  kind text not null default 'invoice',
  currency text not null default 'USD',
  amount numeric not null,
  amount_usd numeric,
  issue_date date not null,
  billing_period text,
  hourly_rate numeric,
  source_file text,
  created_at timestamptz not null default now(),
  unique (agency_id, vendor, document_number)
);

create table if not exists public.watchdog_audit_runs (
  id uuid primary key default gen_random_uuid(),
  agency_id text not null references public.watchdog_agencies(id) on delete cascade,
  run_at timestamptz not null default now(),
  as_of_date date not null,
  mode text not null,
  model text not null,
  documents_scanned integer not null default 0,
  finding_count integer not null default 0,
  total_estimated_leak_usd numeric not null default 0,
  summary_note text
);

create table if not exists public.watchdog_findings (
  id text primary key,
  agency_id text not null references public.watchdog_agencies(id) on delete cascade,
  type text not null,
  severity text not null check (severity in ('low', 'medium', 'high', 'critical')),
  vendor text not null,
  document_number text not null,
  source_file text not null,
  currency text not null default 'USD',
  estimated_impact_native numeric not null default 0,
  estimated_impact_usd numeric not null default 0,
  title text not null,
  summary text not null,
  evidence text,
  recommended_action text,
  deadline_date date,
  review_status text not null default 'pending' check (review_status in ('pending', 'approved', 'dismissed')),
  review_note text,
  created_at timestamptz not null default now()
);

create table if not exists public.watchdog_email_drafts (
  id text primary key,
  agency_id text not null references public.watchdog_agencies(id) on delete cascade,
  vendor text not null,
  document_number text not null,
  to_email text not null,
  subject text not null,
  body text not null,
  related_finding_ids text[] not null default '{}',
  status text not null default 'pending_human_approval'
    check (status in ('pending_human_approval', 'approved', 'dismissed')),
  updated_at timestamptz not null default now()
);

-- Enable Row Level Security (strict multi-tenant isolation)
alter table public.watchdog_agencies enable row level security;
alter table public.watchdog_vendor_contracts enable row level security;
alter table public.watchdog_vendor_rules enable row level security;
alter table public.watchdog_invoice_history enable row level security;
alter table public.watchdog_audit_runs enable row level security;
alter table public.watchdog_findings enable row level security;
alter table public.watchdog_email_drafts enable row level security;

create policy "Owners manage own agency"
  on public.watchdog_agencies for all
  using (auth.uid() = owner_user_id)
  with check (auth.uid() = owner_user_id);

create policy "Owners access own contracts"
  on public.watchdog_vendor_contracts for all
  using (exists (select 1 from public.watchdog_agencies a where a.id = agency_id and a.owner_user_id = auth.uid()));

create policy "Owners access own rules"
  on public.watchdog_vendor_rules for all
  using (exists (select 1 from public.watchdog_agencies a where a.id = agency_id and a.owner_user_id = auth.uid()));

create policy "Owners access own history"
  on public.watchdog_invoice_history for all
  using (exists (select 1 from public.watchdog_agencies a where a.id = agency_id and a.owner_user_id = auth.uid()));

create policy "Owners access own runs"
  on public.watchdog_audit_runs for all
  using (exists (select 1 from public.watchdog_agencies a where a.id = agency_id and a.owner_user_id = auth.uid()));

create policy "Owners access own findings"
  on public.watchdog_findings for all
  using (exists (select 1 from public.watchdog_agencies a where a.id = agency_id and a.owner_user_id = auth.uid()));

create policy "Owners access own drafts"
  on public.watchdog_email_drafts for all
  using (exists (select 1 from public.watchdog_agencies a where a.id = agency_id and a.owner_user_id = auth.uid()));

-- Seed a default agency row for quick local sync tests (update owner_user_id once auth is enabled)
insert into public.watchdog_agencies (id, name)
values ('default-agency', 'Northstar Digital Studio')
on conflict (id) do nothing;

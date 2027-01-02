import seedHistoryJson from "../data/seed-history.json" with { type: "json" };

export const BUNDLED_SEED_HISTORY = seedHistoryJson;

export const BUNDLED_SAMPLE_DOCS: Record<string, string> = {
  "01-figma-dec-2026.txt": `Type: invoice
Vendor: Figma
Vendor Email: billing@figma.example
Document Number: FIG-2026-1204
Currency: USD
Amount: 243.00
Issue Date: 2026-12-01
Due Date: 2026-12-31
Billing Period: 2026-12
Line Items:
- Professional Editor Seat (updated tier) | qty=4 | unit=seat | unitPrice=54.00 | total=216.00
- Dev Mode Add-on | qty=1 | unit=seat | unitPrice=27.00 | total=27.00
Notes: Auto-upgraded Dev Mode add-on enabled during November trial.
`,
  "02-vercel-dec-dup.txt": `Type: invoice
Vendor: Vercel
Vendor Email: invoices@vercel.example
Document Number: VCL-2026-1198
Currency: USD
Amount: 140.00
Issue Date: 2026-12-08
Due Date: 2026-12-28
Billing Period: 2026-12
Line Items:
- Pro Team Plan (December 2026) | qty=1 | unit=month | unitPrice=140.00 | total=140.00
Notes: Automated card retry receipt for Pro Team Plan.
`,
  "03-slack-annual-renewal.txt": `Type: contract
Vendor: Slack
Vendor Email: renewals@slack.example
Document Number: SLK-ORDER-2026-A
Currency: USD
Amount: 1800.00
Issue Date: 2026-01-25
Auto Renew: true
Renewal Date: 2027-01-25
Notice Days: 30
Line Items:
- Slack Pro Annual Subscription (15 seats) | qty=15 | unit=seat | unitPrice=120.00 | total=1800.00
Notes: Subscription renews automatically for 12 months unless written cancellation notice is received at least 30 days prior to Renewal Date.
`,
  "04-maya-contractor-inv.txt": `Type: invoice
Vendor: Maya Lin Design
Vendor Email: maya@mayalindesign.example
Document Number: MLD-2026-11
Currency: USD
Amount: 2375.00
Issue Date: 2026-12-12
Due Date: 2026-12-27
Billing Period: 2026-12
Hourly Rate: 95.00
Line Items:
- Brand & Landing Page Design Sprint | qty=25 | unit=hour | unitPrice=95.00 | total=2375.00
Notes: Updated Q4 freelance rate applied. Payment via ACH net 15.
`,
  "05-linear-dec-clean.txt": `Type: invoice
Vendor: Linear
Vendor Email: billing@linear.example
Document Number: LIN-2026-122
Currency: USD
Amount: 96.00
Issue Date: 2026-12-10
Due Date: 2027-01-09
Billing Period: 2026-12
Line Items:
- Standard Workspace (12 seats) | qty=12 | unit=seat | unitPrice=8.00 | total=96.00
Notes: Regular monthly subscription billing.
`,
  "06-aws-dec-clean.txt": `Type: invoice
Vendor: Amazon Web Services
Vendor Email: billing@aws.example
Document Number: AWS-2026-12
Currency: USD
Amount: 312.50
Issue Date: 2026-12-18
Due Date: 2027-01-17
Billing Period: 2026-12
Line Items:
- Hosting, RDS & CloudFront usage | qty=1 | unit=month | unitPrice=312.50 | total=312.50
Notes: Standard monthly metered infrastructure bill.
`,
};

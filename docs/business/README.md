# How Evercrest works — owner's explanation

The owner's own answers to the business questionnaire, saved word for word, part by part.
These are the source of truth for the business rules; the system is rebuilt around them once all parts are in.
Each part has the owner's answer, then open questions noted while reading (not yet asked or answered).

| Part | Topic | File |
|---|---|---|
| 1 | Company overview and the work we do | [part-1-company.md](part-1-company.md) |
| 2 | One real job from start to finish | [part-2-job-flow.md](part-2-job-flow.md) |
| ex | Real job: diesel to Syria (master sheet + transporter settlement form) | [example-diesel-syria.md](example-diesel-syria.md) |
| 3 | Customers | [part-3-customers.md](part-3-customers.md) |
| 4 | Transport | [part-4-transport.md](part-4-transport.md) |
| 5 | Field work and staff | [part-5-field-staff.md](part-5-field-staff.md) |
| 6 | Product supply | [part-6-product-supply.md](part-6-product-supply.md) |
| 7 | Suppliers, subcontractors and other costs | [part-7-suppliers-costs.md](part-7-suppliers-costs.md) |
| 8 | Money handling | [part-8-money.md](part-8-money.md) |
| 9 | Approvals and control | [part-9-approvals-control.md](part-9-approvals-control.md) |
| 10 | Documents | [part-10-documents.md](part-10-documents.md) |
| 11 | Your team | [part-11-team.md](part-11-team.md) |
| 12 | Problems today | [part-12-problems.md](part-12-problems.md) |

## After all parts

- [design-proposal.md](design-proposal.md) — the proposed design (v1), for the owner's approval
- [open-questions.md](open-questions.md) — the 43 questions still open, consolidated

## Build log

- **Step 1 (rule card, trips, import)** — built 2026-10-27: `job_terms` / `job_routes` / `fee_types` / `job_fees` / `trip_fees` / `trip_imports`, live trip grid, Excel import with preview. Verified against the real DIESEL sheet: 197 rows imported, all 112 discharged trips equal the Excel formulas (with the two agreed corrections).
- **Guide, chapter 1** — written 2026-11-18 (`docs/guide/`, published as a page). Writing it found and fixed: a trip paid by the old per-trip settlement could also be claimed; a fine waiver waiting for approval did not hold the trip back from claims; advances above the rule card's limit went through without approval when below the payment limit; the storage's three-column discharge list was refused by the importer; the entry line paid advances from the IQD safe on a USD job; no screen could reverse a payment.
- **Step 2 (claims and carrier accounts)** — built 2026-11-18: claims by whoever brings the papers (manifest check, papers brought with the claim, duplicate blocking at the database, posting to the claimant's running account, part payments, cancellation with reversal), fine waivers through approval, site settlements imported and compared line by line with approval that claims and pays per driver. Tests: `tests/claims.test.ts`, `tests/remote.test.ts`, `e2e/claims-flow.mjs`. Open for step 3: the site's over/under-payments land on that cash box's count.
- **Step 1f (one-screen trip, grid, filters)** — built 2026-10-27: trip dialog with full form and change history, spreadsheet-style entry grid, column filters/sort/search/date ranges/chips, company-wide Trips page. Owner decided: dialog + grid (no separate page); staff may edit saved trips, with who/what/from/to recorded; saved filter groups to be decided at the end.
- **Steps 1–2 corrections (2026-11)** — papers not coming (approval), contract files, job team, prices by route, kinds of fees ticked per trip and paid in one payment; cuts held for transporters and deductions kept by the company; fees the driver paid (receipt or approved exception) and fees on the customer's invoice as pass-through (owner chose option A); customs duty (rate per MT on the job, customs MT per trip, the job's customs agent paid in lump sums, duty booked against him, his statement compared per truck, customs on its own line in the job's profit).

## Planned for step 3 (owner's answers, 2026-12; screens sent for approval, waits for the owner's go)

- **Cash boxes in both currencies:** one box per holder holding USD and IQD side by side (never added in the books; a total "at today's rate" for information only). The test boxes are merged ("Office safe"). Every partner, exchanger and owner account is likewise one account in both currencies.
- **Cash counts:** totals per currency (no notes), monthly or sooner, no witness needed. A difference waits for approval and goes to the holder (he owes it), a job's cost, or a company loss/gain (forgiven).
- **Daily book rate** entered by the accountant; buy/sell rates are typed on each exchange when one happens. Exchanges are recorded at the rate of the deal, with no exchange gain or loss (the books never convert). Paying in the other currency uses the day's book rate.
- **Moving money:** one transfer screen between any cash box, exchanger, employee carrying cash, or owner; optional fee (usually recorded later from the exchanger's statement); "for which job?" — empty means company overhead, chosen on purpose.
- **Exchangers (any number):** lend, hold the company's money, pay anything for it (claims, customs agents, sites, locally and abroad), exchange; transfer fees outside the city are the company's, typed when their statement comes; their financing price per MT loaded (or per trip) is set per job from a date and booked monthly; their PDF statements are attached and checked line by line (Excel, if any, imported and matched).
- **Employees with accounts** for cash shortages and site overpayments. A site overpayment, after approval, goes to the employee, a company expense, or the related partner (transporter, driver, other).
- **Transporter accounts across jobs:** one balance per transporter; a payment goes against the whole balance and is shared out to the oldest open claims first (or the claims chosen); what he owes on one job is set against what the company owes him on another, with a record; one statement for all jobs, grouped by job, printable, filterable by job. Not for drivers working directly with the company.
- **Owners:** six family owners and one outside partner, each with a current account in both currencies (owed or owing); money taken out or put in is a transfer, never a cost; statement per owner.
- **Manual journal entries:** every income or cost line names an open job, or "No job: company overhead" chosen on purpose (owner agreed).

## Planned later (owner's answers, 2026-12)

- **Profit sharing (with step 5, when invoices put revenue in the books):** the outside partner's percentage (usually 10%, decided by the boss at the end of each job, typed by finance, approved by the boss) comes first, the rest is shared among the six family owners by their percentages (entered by the owner in Setup, from a date; must total 100%); a "company keeps" percentage (0% today) for flexibility; profit and loss alike; USD and IQD each shared in its own currency; one job or several together; a provisional share on an estimate, then the final share posts only the difference.
- **Company overheads (with step 7):** each month's company-overhead costs are shared among the jobs active that month by MT loaded; months with no active job are settled yearly among the owners.
- **Banks:** later.

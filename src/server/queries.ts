import "server-only";
import { and, desc, eq, ilike, inArray, notInArray, or, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { deductionTypes, tripDeductions, feeTypes, tripFees, contractFiles, jobMembers, journalLines, customFields, roles, rolePermissions, userRoles, accounts, approvalRequests, catalogItems, contracts, invoiceLines, invoices, projects, rates, businessPartners, documentRequirements, documents, documentTypes, jobs, jobTypes, moneyAccounts, partnerRoles, payStatements, trips, trucks, units, users } from "@/db/schema";
import { documentChecklist, pendingPaperWaivers } from "@/domain/documents/documents";
import { unpaidFees } from "@/domain/transport/fees";
import { invoiceDetail, jobProfitability } from "@/domain/finance/invoices";
import { auditLog, jobHistory } from "@/domain/management/history";
import { jobBreakdown, jobProfitReport, jobTransactions, monthlySummary, totalsByCurrency, workQueues } from "@/domain/management/reports";
import { awaitingStatement, listStatements, openStatementDebts, statementDetail } from "@/domain/transport/statements";
import { tripAdvances } from "@/domain/finance/payments";
import { getJob, jobBlockers, nextActionInfo } from "@/domain/jobs/commands";
import { listActivities } from "@/domain/jobs/activities";
import { applicableFields } from "@/domain/jobs/custom-fields";
import { listWorkOrders } from "@/domain/field/work-orders";
import { listDeliveries } from "@/domain/supply/deliveries";
import { quantityDifference } from "@/domain/transport/trips";
import { loadRuleCard } from "@/domain/transport/terms";
import { getTripImport, type ImportRow, planImport } from "@/domain/transport/trip-import";
import { type TripFilters, type TripLine, tripLines } from "@/domain/transport/trip-view";
import { tripHistory } from "@/domain/transport/trip-edit";
import { carrierClaims, claimDetail, listClaims, previewClaim, tripWaivers } from "@/domain/transport/claims";
import { compareRemoteSettlement, getRemoteSettlement, listRemoteSettlements, type RemoteRow } from "@/domain/transport/remote";
import { billedTripIds, calculateSettlement, postedSettlement, type SettlementCalculation } from "@/domain/transport/settlement";
import { type Actor, can, requirePermission } from "./authz";
import { cutReleaseList, heldCuts } from "@/domain/transport/held-cuts";
import { compareCustomsStatement, jobCustomsView } from "@/domain/transport/customs";
import { getSetting } from "./settings";
import { balanceSheet, profitAndLoss } from "@/domain/accounting/statements";
import { trialBalance } from "@/domain/accounting/ledger";
import { exchangeList, journalList, moneyAccountBalances, partnerBalancesList, partnerLedger, periodsOfYear } from "@/domain/accounting/views";
import { dec, toStr } from "@/domain/money";

/** Read models for screens. Every read checks permission server-side, like commands. */

export async function activeJobs(db: Db, actor: Actor) {
  requirePermission(actor, "jobs.view");
  const rows = await db
    .select({ job: jobs, customer: businessPartners.name, type: jobTypes.name })
    .from(jobs)
    .innerJoin(businessPartners, eq(businessPartners.id, jobs.customerId))
    .innerJoin(jobTypes, eq(jobTypes.id, jobs.jobTypeId))
    .where(and(eq(jobs.companyId, actor.companyId), inArray(jobs.status, ["draft", "open", "in_progress", "pending", "completed"])))
    .orderBy(desc(jobs.createdAt))
    .limit(100);
  return Promise.all(rows.map(async (r) => ({ ...r, nextAction: await nextActionInfo(db, r.job) })));
}

export async function jobWorkspace(db: Db, actor: Actor, jobId: string) {
  requirePermission(actor, "jobs.view");
  const job = await getJob(db, actor.companyId, jobId);
  const [customer] = await db.select().from(businessPartners).where(eq(businessPartners.id, job.customerId));
  const tripRows = await db
    .select({ trip: trips, driver: businessPartners.name, plate: trucks.plate })
    .from(trips)
    .innerJoin(businessPartners, eq(businessPartners.id, trips.driverId))
    .innerJoin(trucks, eq(trucks.id, trips.truckId))
    .where(eq(trips.jobId, job.id))
    .orderBy(trips.tripNo);
  const showMoney = can(actor, "reports.financial.view") || can(actor, "settlements.create");
  const billed = await billedTripIds(db, tripRows.map((t) => t.trip.id));
  const tripIds = tripRows.map((t) => t.trip.id);
  const invoiceOf = new Map(
    (tripIds.length
      ? await db
          .selectDistinct({ tripId: invoiceLines.tripId, id: invoices.id, no: invoices.invoiceNo })
          .from(invoiceLines)
          .innerJoin(invoices, eq(invoices.id, invoiceLines.invoiceId))
          .where(and(inArray(invoiceLines.tripId, tripIds), eq(invoices.kind, "sales"), eq(invoices.status, "posted")))
      : []
    ).map((r) => [r.tripId!, { id: r.id, no: r.no }]),
  );
  const tripsView = await Promise.all(
    tripRows.map(async (t) => {
      const settlement = await postedSettlement(db, t.trip.id);
      return {
        ...t,
        difference: await quantityDifference(db, t.trip),
        advances: await tripAdvances(db, actor.companyId, t.trip.id),
        billed: billed.has(t.trip.id),
        invoice: invoiceOf.get(t.trip.id) ?? null,
        settlement: settlement ? { no: settlement.settlementNo, calc: settlement.calculation as SettlementCalculation } : null,
        // What settling now would produce, or what is missing (only for discharged, unsettled trips).
        preview: showMoney && !settlement && t.trip.status === "discharged" ? await calculateSettlement(db, actor.companyId, t.trip) : null,
      };
    }),
  );
  const [meta] = await db
    .select({ type: jobTypes.name, responsible: users.displayName, project: projects.name, projectCode: projects.code, contract: contracts.reference, contractTitle: contracts.title })
    .from(jobs)
    .innerJoin(jobTypes, eq(jobTypes.id, jobs.jobTypeId))
    .innerJoin(users, eq(users.id, jobs.responsibleUserId))
    .leftJoin(projects, eq(projects.id, jobs.projectId))
    .leftJoin(contracts, eq(contracts.id, jobs.contractId))
    .where(eq(jobs.id, job.id));
  return {
    job,
    meta,
    activities: await listActivities(db, job.id),
    fields: await applicableFields(db, job),
    workOrders: (job.capabilities as string[]).includes("field_work") ? await listWorkOrders(db, job.id) : [],
    deliveries: (job.capabilities as string[]).includes("products") ? await listDeliveries(db, job.id) : [],
    customer: customer.name,
    nextAction: await nextActionInfo(db, job),
    blockers: await jobBlockers(db, job),
    trips: tripsView,
    team: await db.select({ id: users.id, name: users.displayName }).from(jobMembers).innerJoin(users, eq(users.id, jobMembers.userId)).where(eq(jobMembers.jobId, job.id)).orderBy(users.displayName),
    documents: await documentChecklist(db, job),
    /** Papers with a "paper not coming" request waiting for approval (`${documentTypeId}:${entityId}`). */
    papersPending: [...(await pendingPaperWaivers(db, actor.companyId))],
    // Financial figures only for people allowed to see them.
    // Profit and margins are for the owner and the people he allows (owner's rule: staff never see profit).
    profitability: can(actor, "profit.view") ? await jobProfitability(db, job.id) : null,
    breakdown: can(actor, "profit.view") ? await jobBreakdown(db, job.id) : null,
    transactions: can(actor, "reports.financial.view") ? await jobTransactions(db, job.id) : null,
  };
}

/** Choices for forms. Only active records. */
export async function formOptions(db: Db, actor: Actor) {
  const partnersWith = async (role: "driver" | "transporter" | "customer" | "contractor") =>
    db
      .select({ id: businessPartners.id, name: businessPartners.name })
      .from(businessPartners)
      .innerJoin(partnerRoles, and(eq(partnerRoles.partnerId, businessPartners.id), eq(partnerRoles.role, role)))
      .where(and(eq(businessPartners.companyId, actor.companyId), eq(businessPartners.active, true)))
      .orderBy(businessPartners.name);
  const o = {
    drivers: await partnersWith("driver"),
    transporters: await partnersWith("transporter"),
    customers: await partnersWith("customer"),
    jobTypes: await db.select({ id: jobTypes.id, name: jobTypes.name }).from(jobTypes).where(eq(jobTypes.companyId, actor.companyId)).orderBy(jobTypes.name),
    moneyAccounts: await db.select({ id: moneyAccounts.id, name: moneyAccounts.name, currency: moneyAccounts.currency }).from(moneyAccounts).where(and(eq(moneyAccounts.companyId, actor.companyId), eq(moneyAccounts.active, true))).orderBy(moneyAccounts.name),
    documentTypes: await db.select({ id: documentTypes.id, name: documentTypes.name }).from(documentTypes).where(eq(documentTypes.companyId, actor.companyId)).orderBy(documentTypes.name),
    units: await db.select({ code: units.code, name: units.name }).from(units).orderBy(units.code),
    products: await db.select({ id: catalogItems.id, name: catalogItems.name }).from(catalogItems).where(and(eq(catalogItems.companyId, actor.companyId), eq(catalogItems.kind, "product"), eq(catalogItems.active, true))).orderBy(catalogItems.name),
    projects: await db.select({ id: projects.id, code: projects.code, name: projects.name, customer: businessPartners.name }).from(projects).innerJoin(businessPartners, eq(businessPartners.id, projects.customerId)).where(and(eq(projects.companyId, actor.companyId), eq(projects.status, "open"))).orderBy(projects.code),
    contracts: await db.select({ id: contracts.id, reference: contracts.reference, title: contracts.title, partner: businessPartners.name }).from(contracts).innerJoin(businessPartners, eq(businessPartners.id, contracts.partnerId)).where(and(eq(contracts.companyId, actor.companyId), inArray(contracts.status, ["draft", "active"]))).orderBy(contracts.reference),
    contractors: await partnersWith("contractor"),
    suppliers: await db
      .selectDistinct({ id: businessPartners.id, name: businessPartners.name })
      .from(businessPartners)
      .innerJoin(partnerRoles, and(eq(partnerRoles.partnerId, businessPartners.id), inArray(partnerRoles.role, ["supplier", "contractor"])))
      .where(and(eq(businessPartners.companyId, actor.companyId), eq(businessPartners.active, true)))
      .orderBy(businessPartners.name),
    expenseAccounts: await db
      .select({ id: accounts.id, code: accounts.code, name: accounts.name })
      .from(accounts)
      .where(and(eq(accounts.companyId, actor.companyId), eq(accounts.type, "expense"), eq(accounts.postable, true), eq(accounts.active, true)))
      .orderBy(accounts.code),
    users: await db.select({ id: users.id, name: users.displayName }).from(users).where(and(eq(users.companyId, actor.companyId), eq(users.active, true))).orderBy(users.displayName),
    /** The kinds of fees operations tick on a trip (set up in Setup → Accounting & money). */
    /** Every kind of fee, also those no longer in use (a trip keeps the fees it already has); forms offer the ones in use. */
    allFeeTypes: await db.select({ id: feeTypes.id, name: feeTypes.name, defaultAmount: feeTypes.defaultAmount, defaultCurrency: feeTypes.defaultCurrency, defaultBasis: feeTypes.defaultBasis, paidBy: feeTypes.paidBy, deductFromCarrier: feeTypes.deductFromCarrier, billedToCustomer: feeTypes.billedToCustomer, active: feeTypes.active }).from(feeTypes).where(eq(feeTypes.companyId, actor.companyId)).orderBy(feeTypes.name),
    /** The kinds of deduction the company keeps as income, ticked on a trip. */
    allDeductionTypes: await db.select({ id: deductionTypes.id, name: deductionTypes.name, defaultAmount: deductionTypes.defaultAmount, defaultCurrency: deductionTypes.defaultCurrency, active: deductionTypes.active }).from(deductionTypes).where(eq(deductionTypes.companyId, actor.companyId)).orderBy(deductionTypes.name),
  };
  // The kinds offered on new entries: only those in use.
  return { ...o, feeTypes: o.allFeeTypes.filter((x) => x.active), deductionTypes: o.allDeductionTypes.filter((x) => x.active) };
}
export type FormOptions = Awaited<ReturnType<typeof formOptions>>;

/** Requests waiting for a decision. The requester's own requests are shown but cannot be approved by them. */
export async function pendingApprovals(db: Db, actor: Actor) {
  requirePermission(actor, "approvals.decide");
  const rows = await db
    .select({ req: approvalRequests, requester: users.displayName })
    .from(approvalRequests)
    .innerJoin(users, eq(users.id, approvalRequests.requestedBy))
    .where(and(eq(approvalRequests.companyId, actor.companyId), eq(approvalRequests.status, "pending")))
    .orderBy(approvalRequests.createdAt);
  return rows.map(({ req, requester }) => {
    const input = req.input as Record<string, unknown>;
    return {
      id: req.id,
      command: req.command,
      summary: req.summary,
      requester,
      own: req.requestedBy === actor.userId,
      createdAt: req.createdAt,
      amount: typeof input.amount === "string" ? input.amount : null,
      currency: typeof input.currency === "string" ? input.currency : null,
    };
  });
}

/** Documents received and waiting for verification, with what they belong to. */
export async function documentsToVerify(db: Db, actor: Actor) {
  requirePermission(actor, "documents.verify");
  const rows = await db
    .select({ doc: documents, type: documentTypes.name, jobNo: jobs.jobNo, jobId: jobs.id, receivedBy: users.displayName })
    .from(documents)
    .innerJoin(documentTypes, eq(documentTypes.id, documents.documentTypeId))
    .innerJoin(users, eq(users.id, documents.receivedBy))
    .leftJoin(jobs, eq(jobs.id, documents.jobId))
    .where(and(eq(documents.companyId, actor.companyId), eq(documents.status, "received")))
    .orderBy(documents.createdAt);
  const tripIds = rows.filter((r) => r.doc.entityType === "trip").map((r) => r.doc.entityId);
  const tripNos = tripIds.length ? await db.select({ id: trips.id, no: trips.tripNo }).from(trips).where(inArray(trips.id, tripIds)) : [];
  return rows.map((r) => ({
    id: r.doc.id,
    type: r.type,
    reference: r.doc.reference,
    jobId: r.jobId,
    target: r.doc.entityType === "trip" ? tripNos.find((x) => x.id === r.doc.entityId)?.no ?? "" : r.jobNo ?? "",
    receivedBy: r.receivedBy,
    receivedAt: r.doc.createdAt,
  }));
}

/** Everything the setup page shows. Each section is only loaded for users allowed to manage it. */
async function accountsInUse(db: Db, companyId: string): Promise<string[]> {
  const rows = await db.execute(sql`
    select distinct id::text as id from (
      select account_id as id from journal_lines
      union select ledger_account_id from money_accounts where company_id = ${companyId}
      union select parent_id from accounts where company_id = ${companyId} and parent_id is not null
      union select expense_account_id from fee_types where company_id = ${companyId} and expense_account_id is not null
      union select counter_account_id from payments where company_id = ${companyId} and counter_account_id is not null
      union select balance_account_id from invoices where company_id = ${companyId}
      union select account_id from invoice_lines
    ) x where id is not null`);
  const used = new Set((rows as unknown as { rows: { id: string }[] }).rows.map((r) => r.id));
  const map = ((await getSetting(db, companyId, "accounting.posting_accounts")) ?? {}) as Record<string, string>;
  const codes = new Set(Object.values(map));
  for (const a of await db.select({ id: accounts.id, code: accounts.code }).from(accounts).where(eq(accounts.companyId, companyId))) if (codes.has(a.code)) used.add(a.id);
  return [...used];
}

export async function setupData(db: Db, actor: Actor) {
  const c = actor.companyId;
  const has = (p: Parameters<typeof can>[1]) => can(actor, p);
  const partners = has("partners.manage")
    ? await db.select({ id: businessPartners.id, name: businessPartners.name, phone: businessPartners.phone, roles: sql<string[]>`array_agg(${partnerRoles.role} order by ${partnerRoles.role})` })
        .from(businessPartners).leftJoin(partnerRoles, eq(partnerRoles.partnerId, businessPartners.id))
        .where(eq(businessPartners.companyId, c)).groupBy(businessPartners.id).orderBy(businessPartners.name).limit(500)
    : null;
  const accountList = has("accounts.manage") || has("settings.manage") || has("money_accounts.manage")
    ? await db.select().from(accounts).where(eq(accounts.companyId, c)).orderBy(accounts.code)
    : [];
  return {
    partners,
    accounts: has("accounts.manage") ? accountList : null,
    /** Accounts that something uses (postings, a cash box, the posting map …): these cannot be deleted. */
    accountsInUse: has("accounts.manage") ? await accountsInUse(db, c) : [],
    moneyAccounts: has("money_accounts.manage") ? await db.select().from(moneyAccounts).where(eq(moneyAccounts.companyId, c)).orderBy(moneyAccounts.name) : null,
    /** Asset accounts restricted to one currency: the only valid backing for a cash box or bank account. */
    cashLedgerAccounts: accountList.filter((a) => a.type === "asset" && a.postable && a.currency),
    postableAccounts: accountList.filter((a) => a.postable && a.active),
    /** The kinds of fees (set up here; ticked on each trip). */
    feeTypes: has("job_terms.manage") ? await db.select().from(feeTypes).where(eq(feeTypes.companyId, c)).orderBy(feeTypes.name) : null,
    deductionTypes: has("job_terms.manage") ? await db.select().from(deductionTypes).where(eq(deductionTypes.companyId, c)).orderBy(deductionTypes.name) : null,
    incomeAccounts: accountList.filter((a) => a.type === "income" && a.postable && a.active),
    expenseAccounts: accountList.filter((a) => a.type === "expense" && a.postable && a.active),
    settings: has("settings.manage")
      ? {
          posting: (await getSetting(db, c, "accounting.posting_accounts")) ?? {},
          limits: (await getSetting(db, c, "approvals.payment_out_limits")) ?? {},
          transitDays: (await getSetting(db, c, "alerts.trip_transit_days")) ?? null,
          rounding: (await getSetting(db, c, "rounding.final_increment")) ?? {},
        }
      : null,
    contracts: has("contracts.manage")
      ? await db.select({ c: contracts, partner: businessPartners.name }).from(contracts).innerJoin(businessPartners, eq(businessPartners.id, contracts.partnerId)).where(eq(contracts.companyId, c)).orderBy(desc(contracts.createdAt))
      : null,
    /** The scanned contracts and amendments, newest first (opened only through /api/contracts/files/[id]). */
    contractFiles: has("contracts.manage")
      ? await db.select({ id: contractFiles.id, contractId: contractFiles.contractId, kind: contractFiles.kind, fileName: contractFiles.fileName, note: contractFiles.note, createdAt: contractFiles.createdAt }).from(contractFiles).where(eq(contractFiles.companyId, c)).orderBy(desc(contractFiles.createdAt))
      : [],
    projects: has("projects.manage")
      ? await db.select({ p: projects, customer: businessPartners.name, contract: contracts.reference }).from(projects).innerJoin(businessPartners, eq(businessPartners.id, projects.customerId)).leftJoin(contracts, eq(contracts.id, projects.contractId)).where(eq(projects.companyId, c)).orderBy(desc(projects.createdAt))
      : null,
    customers: has("contracts.manage") || has("projects.manage")
      ? await db.select({ id: businessPartners.id, name: businessPartners.name }).from(businessPartners).innerJoin(partnerRoles, and(eq(partnerRoles.partnerId, businessPartners.id), eq(partnerRoles.role, "customer"))).where(eq(businessPartners.companyId, c)).orderBy(businessPartners.name)
      : [],
    rates: has("rates.manage")
      ? await db.select({ r: rates, product: catalogItems.name }).from(rates).leftJoin(catalogItems, eq(catalogItems.id, rates.productId)).where(eq(rates.companyId, c)).orderBy(rates.rateType, desc(rates.effectiveFrom))
      : null,
    products: has("rates.manage") || has("catalog.manage") ? await db.select().from(catalogItems).where(eq(catalogItems.companyId, c)).orderBy(catalogItems.name) : null,
    jobTypes: has("job_types.manage") ? await db.select().from(jobTypes).where(eq(jobTypes.companyId, c)).orderBy(jobTypes.name) : null,
    documentTypes: has("documents.configure") ? await db.select().from(documentTypes).where(eq(documentTypes.companyId, c)).orderBy(documentTypes.name) : null,
    documentRules: has("documents.configure")
      ? await db.select({ r: documentRequirements, type: documentTypes.name }).from(documentRequirements).innerJoin(documentTypes, eq(documentTypes.id, documentRequirements.documentTypeId)).where(eq(documentRequirements.companyId, c))
      : null,
    /** What a document rule or custom field can target: job types, customers, contracts (names for display). */
    targets: has("documents.configure") || has("job_types.manage")
      ? {
          jobTypes: await db.select({ id: jobTypes.id, name: jobTypes.name }).from(jobTypes).where(eq(jobTypes.companyId, c)).orderBy(jobTypes.name),
          customers: await db.select({ id: businessPartners.id, name: businessPartners.name }).from(businessPartners).innerJoin(partnerRoles, and(eq(partnerRoles.partnerId, businessPartners.id), eq(partnerRoles.role, "customer"))).where(eq(businessPartners.companyId, c)).orderBy(businessPartners.name),
          contracts: await db.select({ id: contracts.id, name: contracts.reference }).from(contracts).where(eq(contracts.companyId, c)).orderBy(contracts.reference),
        }
      : null,
    customFields: has("job_types.manage") ? await db.select().from(customFields).where(eq(customFields.companyId, c)).orderBy(customFields.label) : null,
  };
}

/** Posted invoices/bills that still have an amount outstanding, with that amount. */
export async function openInvoices(db: Db, actor: Actor) {
  requirePermission(actor, "reports.financial.view");
  const rows = await db
    .select({
      id: invoices.id,
      no: invoices.invoiceNo,
      kind: invoices.kind,
      partner: businessPartners.name,
      currency: invoices.currency,
      total: invoices.total,
      dueDate: invoices.dueDate,
      paid: sql<string>`coalesce((select sum(p.amount) from payments p where p.invoice_id = ${invoices.id} and p.status = 'posted'), 0)`,
    })
    .from(invoices)
    .innerJoin(businessPartners, eq(businessPartners.id, invoices.partnerId))
    .where(and(eq(invoices.companyId, actor.companyId), eq(invoices.status, "posted")))
    .orderBy(invoices.invoiceDate);
  return rows
    .map((r) => ({ ...r, outstanding: toStr(dec(r.total).minus(dec(r.paid))) }))
    .filter((r) => dec(r.outstanding).gt(0));
}

export async function financeReports(db: Db, actor: Actor, from: string, to: string) {
  requirePermission(actor, "reports.financial.view");
  return {
    pl: await profitAndLoss(db, actor.companyId, from, to),
    bs: await balanceSheet(db, actor.companyId, to),
  };
}

export async function financeOptions(db: Db, actor: Actor) {
  requirePermission(actor, "invoices.create");
  const c = actor.companyId;
  return {
    partners: await db
      .select({ id: businessPartners.id, name: businessPartners.name, roles: sql<string[]>`array_agg(${partnerRoles.role})` })
      .from(businessPartners)
      .innerJoin(partnerRoles, eq(partnerRoles.partnerId, businessPartners.id))
      .where(and(eq(businessPartners.companyId, c), eq(businessPartners.active, true)))
      .groupBy(businessPartners.id)
      .orderBy(businessPartners.name),
    incomeAccounts: await db.select().from(accounts).where(and(eq(accounts.companyId, c), eq(accounts.type, "income"), eq(accounts.postable, true), eq(accounts.active, true))).orderBy(accounts.code),
    costAccounts: await db.select().from(accounts).where(and(eq(accounts.companyId, c), inArray(accounts.type, ["expense", "asset"]), eq(accounts.postable, true), eq(accounts.active, true))).orderBy(accounts.code),
    openJobs: await db.select({ id: jobs.id, jobNo: jobs.jobNo, name: jobs.name }).from(jobs).where(and(eq(jobs.companyId, c), inArray(jobs.status, ["open", "in_progress", "pending", "completed"]))).orderBy(desc(jobs.createdAt)).limit(200),
    moneyAccounts: await db.select({ id: moneyAccounts.id, name: moneyAccounts.name, currency: moneyAccounts.currency }).from(moneyAccounts).where(and(eq(moneyAccounts.companyId, c), eq(moneyAccounts.active, true))),
  };
}

/** Pay statements: settled trips waiting for one (per party), existing statements, and money accounts to pay from. */
export async function statementsOverview(db: Db, actor: Actor) {
  requirePermission(actor, "settlements.create");
  const [drivers, transporters, list, debts] = await Promise.all([
    awaitingStatement(db, actor.companyId, "driver"),
    awaitingStatement(db, actor.companyId, "transporter"),
    listStatements(db, actor.companyId),
    openStatementDebts(db, actor.companyId),
  ]);
  return { awaiting: { driver: drivers, transporter: transporters }, list, debts };
}

export async function statementView(db: Db, actor: Actor, statementId: string) {
  requirePermission(actor, "settlements.create");
  const detail = await statementDetail(db, actor.companyId, statementId);
  const payFrom = can(actor, "payments.create")
    ? await db
        .select({ id: moneyAccounts.id, name: moneyAccounts.name, currency: moneyAccounts.currency })
        .from(moneyAccounts)
        .where(and(eq(moneyAccounts.companyId, actor.companyId), eq(moneyAccounts.active, true), eq(moneyAccounts.currency, detail.statement.currency)))
    : [];
  return { ...detail, payFrom };
}

export async function invoiceView(db: Db, actor: Actor, invoiceId: string) {
  requirePermission(actor, "reports.financial.view");
  return invoiceDetail(db, actor.companyId, invoiceId);
}

/** Reports page: job profitability for a period (optionally one customer), monthly summary, waiting work. */
export async function reportsData(db: Db, actor: Actor, opts: { from: string; to: string; customerId?: string }) {
  requirePermission(actor, "reports.financial.view");
  const jobsReport = await jobProfitReport(db, actor.companyId, opts);
  return {
    jobs: jobsReport,
    totals: totalsByCurrency(jobsReport),
    monthly: await monthlySummary(db, actor.companyId, opts.from, opts.to),
    queues: await workQueues(db, actor.companyId),
    customers: await db
      .select({ id: businessPartners.id, name: businessPartners.name })
      .from(businessPartners)
      .innerJoin(partnerRoles, and(eq(partnerRoles.partnerId, businessPartners.id), eq(partnerRoles.role, "customer")))
      .where(eq(businessPartners.companyId, actor.companyId))
      .orderBy(businessPartners.name),
  };
}

/** Finance → Accounts: trial balance, cash/bank balances, month locks. */
export async function accountsOverview(db: Db, actor: Actor, asOf: string, year: number) {
  requirePermission(actor, "reports.financial.view");
  const tb = await trialBalance(db, actor.companyId, asOf);
  return {
    trialBalance: tb.filter((r) => !dec(r.balance).isZero() || !dec(r.debit).isZero()),
    money: await moneyAccountBalances(db, actor.companyId),
    periods: await periodsOfYear(db, actor.companyId, year),
    accounts: await db.select({ id: accounts.id, code: accounts.code, name: accounts.name, type: accounts.type, currency: accounts.currency }).from(accounts).where(and(eq(accounts.companyId, actor.companyId), eq(accounts.postable, true), eq(accounts.active, true))).orderBy(accounts.code),
  };
}

export async function journalView(db: Db, actor: Actor, from: string, to: string) {
  requirePermission(actor, "reports.financial.view");
  return {
    entries: await journalList(db, actor.companyId, { from, to }),
    accounts: await db.select({ id: accounts.id, code: accounts.code, name: accounts.name, currency: accounts.currency }).from(accounts).where(and(eq(accounts.companyId, actor.companyId), eq(accounts.postable, true), eq(accounts.active, true))).orderBy(accounts.code),
  };
}

export async function exchangeView(db: Db, actor: Actor) {
  requirePermission(actor, "reports.financial.view");
  return { exchanges: await exchangeList(db, actor.companyId), money: await moneyAccountBalances(db, actor.companyId) };
}

export async function partnersFinance(db: Db, actor: Actor) {
  requirePermission(actor, "reports.financial.view");
  return partnerBalancesList(db, actor.companyId);
}

export async function partnerAccount(db: Db, actor: Actor, partnerId: string) {
  requirePermission(actor, "reports.financial.view");
  const ledger = await partnerLedger(db, actor.companyId, partnerId);
  if (!ledger) return null;
  // A carrier's claims (what each one owes or owed) sit next to the account history.
  const claims = ledger.roles.some((r) => r === "driver" || r === "transporter") ? await carrierClaims(db, actor.companyId, partnerId) : [];
  return { ...ledger, claims };
}

/** The job's Claims tab: claims made, site settlements imported, and what a new claim needs. */
export async function jobClaims(db: Db, actor: Actor, jobId: string) {
  requirePermission(actor, "jobs.view");
  const job = await getJob(db, actor.companyId, jobId);
  const [claims, remote, tripPapers] = await Promise.all([
    listClaims(db, actor.companyId, { jobId }),
    can(actor, "claims.manage") ? listRemoteSettlements(db, actor.companyId, jobId) : [],
    db
      .selectDistinct({ id: documentTypes.id, name: documentTypes.name })
      .from(documentRequirements)
      .innerJoin(documentTypes, eq(documentTypes.id, documentRequirements.documentTypeId))
      .where(and(eq(documentRequirements.companyId, actor.companyId), eq(documentRequirements.appliesTo, "trip"), or(
        and(eq(documentRequirements.scope, "job_type"), eq(documentRequirements.scopeId, job.jobTypeId)),
        and(eq(documentRequirements.scope, "customer"), eq(documentRequirements.scopeId, job.customerId)),
        ...(job.contractId ? [and(eq(documentRequirements.scope, "contract"), eq(documentRequirements.scopeId, job.contractId))] : []),
      ))),
  ]);
  return { job, claims, remote: remote.map((r) => ({ ...r.r, money: r.money })), tripPapers, canManage: can(actor, "claims.manage"), canApprove: can(actor, "remote_settlements.approve"), canPay: can(actor, "payments.create") };
}

/** The check before a claim: every manifest with its status and figures. */
export async function claimCheck(db: Db, actor: Actor, input: { jobId: string; manifests: string[]; bringing: string[]; feeReceipts?: boolean }) {
  requirePermission(actor, "claims.manage");
  return previewClaim(db, actor.companyId, input);
}

/** The job's customs: rate, agent, trucks and duty, payments to the agent, bookings, statements. */
export async function jobCustomsData(db: Db, actor: Actor, jobId: string) {
  requirePermission(actor, "jobs.view");
  await getJob(db, actor.companyId, jobId);
  const view = await jobCustomsView(db, actor.companyId, jobId);
  const agents = await db
    .select({ id: businessPartners.id, name: businessPartners.name })
    .from(businessPartners)
    .innerJoin(partnerRoles, and(eq(partnerRoles.partnerId, businessPartners.id), eq(partnerRoles.role, "customs_agent")))
    .where(eq(businessPartners.companyId, actor.companyId))
    .orderBy(businessPartners.name);
  return {
    ...view,
    agents,
    canSet: can(actor, "job_terms.manage"),
    canPay: can(actor, "payments.create"),
    canBook: can(actor, "claims.manage"),
    canReverse: can(actor, "payments.reverse"),
    canImport: can(actor, "trips.manage"),
  };
}

/** The border person's statement compared with the system, truck by truck. */
export async function customsStatementPage(db: Db, actor: Actor, statementId: string) {
  requirePermission(actor, "jobs.view");
  const cmp = await compareCustomsStatement(db, actor.companyId, statementId);
  const job = await getJob(db, actor.companyId, cmp.statement.jobId);
  return { ...cmp, job, canUse: can(actor, "trips.manage") };
}

/** Cuts held for transporters, and the releases (give-backs and closes) so far. */
export async function heldCutsPage(db: Db, actor: Actor, f: { manifests?: string[]; olderThanDays?: number }) {
  requirePermission(actor, "claims.manage");
  const [held, releases] = await Promise.all([heldCuts(db, actor.companyId, f), cutReleaseList(db, actor.companyId)]);
  return { held, releases, canReverse: can(actor, "payments.reverse") };
}

export async function claimsOverview(db: Db, actor: Actor, f: { status?: string[]; claimantId?: string } = {}) {
  requirePermission(actor, "jobs.view");
  const list = await listClaims(db, actor.companyId, f);
  return { list, canManage: can(actor, "claims.manage"), showProfit: can(actor, "profit.view") };
}

export async function claimView(db: Db, actor: Actor, claimId: string) {
  requirePermission(actor, "jobs.view");
  const detail = await claimDetail(db, actor.companyId, claimId);
  const payFrom = can(actor, "payments.create")
    ? await db
        .select({ id: moneyAccounts.id, name: moneyAccounts.name, currency: moneyAccounts.currency })
        .from(moneyAccounts)
        .where(and(eq(moneyAccounts.companyId, actor.companyId), eq(moneyAccounts.active, true), eq(moneyAccounts.currency, detail.claim.currency)))
    : [];
  // The claim's lines in the books, for people who may see the books (read-only; the entry itself is never edited here).
  const ledger =
    can(actor, "reports.financial.view") && detail.claim.journalEntryId
      ? await db
          .select({ code: accounts.code, name: accounts.name, debit: journalLines.debit, credit: journalLines.credit })
          .from(journalLines)
          .innerJoin(accounts, eq(accounts.id, journalLines.accountId))
          .where(eq(journalLines.entryId, detail.claim.journalEntryId))
          .orderBy(desc(journalLines.debit), accounts.code)
      : [];
  return { ...detail, payFrom, ledger, canManage: can(actor, "claims.manage"), canPay: can(actor, "payments.create") };
}

/** A staged site settlement compared with the system, line by line. */
export async function remoteSettlementView(db: Db, actor: Actor, id: string) {
  requirePermission(actor, "claims.manage");
  const rs = await getRemoteSettlement(db, actor.companyId, id);
  const job = await getJob(db, actor.companyId, rs.jobId);
  const [money] = await db.select({ name: moneyAccounts.name, currency: moneyAccounts.currency }).from(moneyAccounts).where(eq(moneyAccounts.id, rs.moneyAccountId));
  const comparison = rs.status === "staged" ? await compareRemoteSettlement(db, actor.companyId, rs.jobId, rs.rows as RemoteRow[]) : null;
  return { rs, job, money, comparison, canApprove: can(actor, "remote_settlements.approve") };
}

/** Users, roles and branches for the admin page. */
export async function adminData(db: Db, actor: Actor) {
  const canUsers = can(actor, "users.manage");
  const canRoles = can(actor, "roles.manage");
  if (!canUsers && !canRoles) requirePermission(actor, "users.manage");
  const c = actor.companyId;
  const userRows = await db.select().from(users).where(eq(users.companyId, c)).orderBy(users.displayName);
  const roleRows = await db.select().from(roles).where(eq(roles.companyId, c)).orderBy(roles.name);
  const perms = roleRows.length ? await db.select().from(rolePermissions).where(inArray(rolePermissions.roleId, roleRows.map((r) => r.id))) : [];
  const assignments = userRows.length ? await db.select().from(userRoles).where(inArray(userRoles.userId, userRows.map((u) => u.id))) : [];
  return {
    canUsers,
    canRoles,
    held: [...actor.permissions],
    users: userRows.map((u) => ({ ...u, roles: assignments.filter((a) => a.userId === u.id).map((a) => roleRows.find((r) => r.id === a.roleId)!).filter(Boolean) })),
    roles: roleRows.map((r) => ({ ...r, permissions: perms.filter((p) => p.roleId === r.id).map((p) => p.permission).sort() })),
  };
}

export async function auditView(db: Db, actor: Actor, f: { from: string; to: string; action?: string; userId?: string }) {
  requirePermission(actor, "audit.view");
  return {
    events: await auditLog(db, actor.companyId, f),
    users: await db.select({ id: users.id, name: users.displayName }).from(users).where(eq(users.companyId, actor.companyId)).orderBy(users.displayName),
  };
}

export async function jobHistoryView(db: Db, actor: Actor, jobId: string) {
  requirePermission(actor, "jobs.view");
  await getJob(db, actor.companyId, jobId);
  return jobHistory(db, actor.companyId, jobId);
}

/** Headline figures for the dashboard (money only for people allowed to see it). */
export async function dashboardKpis(db: Db, actor: Actor) {
  const c = actor.companyId;
  const [active] = await db.select({ n: sql<number>`count(*)::int` }).from(jobs).where(and(eq(jobs.companyId, c), inArray(jobs.status, ["open", "in_progress", "pending"])));
  const [transit] = await db.select({ n: sql<number>`count(*)::int` }).from(trips).where(and(eq(trips.companyId, c), eq(trips.status, "loaded")));
  if (!can(actor, "reports.financial.view")) return { activeJobs: active.n, inTransit: transit.n, money: null };
  const cash = await moneyAccountBalances(db, c);
  const byCur = (rows: { currency: string; balance: string }[]) => {
    const m: Record<string, string> = {};
    for (const r of rows) m[r.currency] = toStr(dec(m[r.currency] ?? "0").plus(dec(r.balance)));
    return m;
  };
  const balances = await partnerBalancesList(db, c);
  const owedToUs: Record<string, string> = {};
  const weOwe: Record<string, string> = {};
  for (const p of balances)
    for (const [cur, b] of Object.entries(p.balances)) {
      if (dec(b).gt(0)) owedToUs[cur] = toStr(dec(owedToUs[cur] ?? "0").plus(dec(b)));
      else weOwe[cur] = toStr(dec(weOwe[cur] ?? "0").plus(dec(b).neg()));
    }
  return { activeJobs: active.n, inTransit: transit.n, money: { cash: byCur(cash.filter((x) => x.active)), owedToUs, weOwe } };
}

/** All jobs with simple filters (search by number/name/customer, status, customer, type). */
export async function jobsList(db: Db, actor: Actor, f: { q?: string; status?: string; customerId?: string; typeId?: string; mine?: boolean }) {
  requirePermission(actor, "jobs.view");
  const conds = [eq(jobs.companyId, actor.companyId)];
  if (f.status === "active" || !f.status) conds.push(inArray(jobs.status, ["draft", "open", "in_progress", "pending", "completed"]));
  else if (f.status !== "all") conds.push(eq(jobs.status, f.status as (typeof jobs.$inferSelect)["status"]));
  if (f.customerId) conds.push(eq(jobs.customerId, f.customerId));
  if (f.typeId) conds.push(eq(jobs.jobTypeId, f.typeId));
  // "My jobs": the person is the main responsible or on the team.
  if (f.mine) conds.push(sql`(${jobs.responsibleUserId} = ${actor.userId} or exists (select 1 from ${jobMembers} where ${jobMembers.jobId} = ${jobs.id} and ${jobMembers.userId} = ${actor.userId}))`);
  if (f.q) conds.push(sql`(${jobs.jobNo} ilike ${`%${f.q}%`} or ${jobs.name} ilike ${`%${f.q}%`} or ${businessPartners.name} ilike ${`%${f.q}%`})`);
  const rows = await db
    .select({ job: jobs, customer: businessPartners.name, type: jobTypes.name, responsible: users.displayName })
    .from(jobs)
    .innerJoin(businessPartners, eq(businessPartners.id, jobs.customerId))
    .innerJoin(jobTypes, eq(jobTypes.id, jobs.jobTypeId))
    .innerJoin(users, eq(users.id, jobs.responsibleUserId))
    .where(and(...conds))
    .orderBy(desc(jobs.createdAt))
    .limit(300);
  return Promise.all(rows.map(async (r) => ({ ...r, nextAction: ["financially_closed", "cancelled"].includes(r.job.status) ? null : await nextActionInfo(db, r.job) })));
}

export type LibraryStatus = "all" | "to_verify" | "missing" | "verified" | "rejected";

/**
 * Every document the company holds, plus the ones still missing on running jobs
 * (from the configured requirements), searchable by reference, job, trip or partner.
 */
export async function documentLibrary(db: Db, actor: Actor, f: { q?: string; status?: LibraryStatus; typeId?: string }) {
  requirePermission(actor, "jobs.view");
  const c = actor.companyId;
  const rows = await db
    .select({ doc: documents, type: documentTypes.name, jobNo: jobs.jobNo, jobName: jobs.name, customer: businessPartners.name, receivedBy: users.displayName })
    .from(documents)
    .innerJoin(documentTypes, eq(documentTypes.id, documents.documentTypeId))
    .innerJoin(users, eq(users.id, documents.receivedBy))
    .leftJoin(jobs, eq(jobs.id, documents.jobId))
    .leftJoin(businessPartners, eq(businessPartners.id, jobs.customerId))
    .where(eq(documents.companyId, c))
    .orderBy(desc(documents.createdAt))
    .limit(1000);
  const tripIds = rows.filter((r) => r.doc.entityType === "trip").map((r) => r.doc.entityId);
  const tripNos = tripIds.length ? await db.select({ id: trips.id, no: trips.tripNo }).from(trips).where(inArray(trips.id, tripIds)) : [];

  // Missing documents: requirements on jobs that are still running.
  const running = await db.select().from(jobs).where(and(eq(jobs.companyId, c), notInArray(jobs.status, ["financially_closed", "cancelled"]))).limit(300);
  const customers = running.length ? await db.select({ id: businessPartners.id, name: businessPartners.name }).from(businessPartners).where(inArray(businessPartners.id, [...new Set(running.map((j) => j.customerId))])) : [];
  const missing: { key: string; type: string; typeId: string; jobId: string; jobNo: string; jobName: string; customer: string; target: string; requiredBefore: string }[] = [];
  for (const job of running) {
    for (const r of await documentChecklist(db, job)) {
      if (r.state !== "missing") continue;
      missing.push({ key: `${job.id}:${r.documentTypeId}:${r.target.id}`, type: r.documentType, typeId: r.documentTypeId, jobId: job.id, jobNo: job.jobNo, jobName: job.name, customer: customers.find((x) => x.id === job.customerId)?.name ?? "", target: r.target.label, requiredBefore: r.requiredBefore });
    }
  }

  const items = rows.map((r) => ({
    id: r.doc.id,
    type: r.type,
    typeId: r.doc.documentTypeId,
    reference: r.doc.reference,
    status: r.doc.status,
    jobId: r.doc.jobId,
    jobNo: r.jobNo,
    jobName: r.jobName,
    customer: r.customer,
    target: r.doc.entityType === "trip" ? tripNos.find((x) => x.id === r.doc.entityId)?.no ?? "" : r.jobNo ?? "",
    receivedBy: r.receivedBy,
    receivedAt: r.doc.createdAt,
    issuedDate: r.doc.issuedDate,
    expiryDate: r.doc.expiryDate,
    reviewNote: r.doc.reviewNote,
    hasFile: Boolean(r.doc.fileKey),
    fileName: r.doc.fileName,
  }));
  const q = f.q?.trim().toLowerCase();
  const match = (...v: (string | null | undefined)[]) => !q || v.some((x) => x?.toLowerCase().includes(q));
  const byType = (id: string) => !f.typeId || id === f.typeId;
  const docs = items.filter((d) => byType(d.typeId) && match(d.type, d.reference, d.jobNo, d.jobName, d.customer, d.target));
  const miss = missing.filter((m) => byType(m.typeId) && match(m.type, m.jobNo, m.jobName, m.customer, m.target));
  const counts = {
    all: docs.length + miss.length,
    to_verify: docs.filter((d) => d.status === "received").length,
    missing: miss.length,
    verified: docs.filter((d) => d.status === "verified").length,
    rejected: docs.filter((d) => d.status === "rejected").length,
  };
  const status = f.status ?? "all";
  const statusOf: Record<string, LibraryStatus> = { received: "to_verify", verified: "verified", rejected: "rejected" };
  return {
    counts,
    documents: status === "all" ? docs : status === "missing" ? [] : docs.filter((d) => statusOf[d.status] === status),
    missing: status === "all" || status === "missing" ? miss : [],
    types: await db.select({ id: documentTypes.id, name: documentTypes.name }).from(documentTypes).where(eq(documentTypes.companyId, c)).orderBy(documentTypes.name),
    canVerify: can(actor, "documents.verify"),
    canRecord: can(actor, "documents.record"),
  };
}

/** One search box for the whole system. Each group is only searched when the user may see it. */
export async function globalSearch(db: Db, actor: Actor, q: string) {
  const term = q.trim();
  if (term.length < 2) return null;
  const c = actor.companyId;
  const like = `%${term.replace(/[%_\\]/g, (m) => `\\${m}`)}%`;
  const has = (p: Parameters<typeof can>[1]) => can(actor, p);
  const finance = has("reports.financial.view") || has("invoices.create");
  const [jobRows, tripRows, invoiceRows, statementRows, partnerRows, documentRows] = await Promise.all([
    has("jobs.view")
      ? db.select({ id: jobs.id, no: jobs.jobNo, name: jobs.name, status: jobs.status, customer: businessPartners.name }).from(jobs).innerJoin(businessPartners, eq(businessPartners.id, jobs.customerId))
          .where(and(eq(jobs.companyId, c), or(ilike(jobs.jobNo, like), ilike(jobs.name, like), ilike(businessPartners.name, like)))).orderBy(desc(jobs.createdAt)).limit(8)
      : [],
    has("jobs.view")
      ? db.select({ id: trips.id, no: trips.tripNo, jobId: trips.jobId, status: trips.status, driver: businessPartners.name, plate: trucks.plate }).from(trips)
          .innerJoin(businessPartners, eq(businessPartners.id, trips.driverId)).innerJoin(trucks, eq(trucks.id, trips.truckId))
          .where(and(eq(trips.companyId, c), or(ilike(trips.tripNo, like), ilike(businessPartners.name, like), ilike(trucks.plate, like)))).orderBy(desc(trips.createdAt)).limit(8)
      : [],
    finance
      ? db.select({ id: invoices.id, no: invoices.invoiceNo, kind: invoices.kind, partner: businessPartners.name, total: invoices.total, currency: invoices.currency }).from(invoices).innerJoin(businessPartners, eq(businessPartners.id, invoices.partnerId))
          .where(and(eq(invoices.companyId, c), or(ilike(invoices.invoiceNo, like), ilike(invoices.externalRef, like), ilike(businessPartners.name, like)))).orderBy(desc(invoices.createdAt)).limit(8)
      : [],
    has("settlements.create")
      ? db.select({ id: payStatements.id, no: payStatements.statementNo, party: payStatements.party, total: payStatements.total, currency: payStatements.currency, status: payStatements.status }).from(payStatements)
          .where(and(eq(payStatements.companyId, c), ilike(payStatements.statementNo, like))).orderBy(desc(payStatements.createdAt)).limit(8)
      : [],
    has("reports.financial.view") || has("partners.manage")
      ? db.select({ id: businessPartners.id, name: businessPartners.name, phone: businessPartners.phone }).from(businessPartners)
          .where(and(eq(businessPartners.companyId, c), or(ilike(businessPartners.name, like), ilike(businessPartners.phone, like)))).orderBy(businessPartners.name).limit(8)
      : [],
    has("jobs.view")
      ? db.select({ id: documents.id, reference: documents.reference, type: documentTypes.name, status: documents.status, jobId: documents.jobId, jobNo: jobs.jobNo }).from(documents)
          .innerJoin(documentTypes, eq(documentTypes.id, documents.documentTypeId)).leftJoin(jobs, eq(jobs.id, documents.jobId))
          .where(and(eq(documents.companyId, c), or(ilike(documents.reference, like), ilike(documentTypes.name, like), ilike(jobs.jobNo, like)))).orderBy(desc(documents.createdAt)).limit(8)
      : [],
  ]);
  return { jobs: jobRows, trips: tripRows, invoices: invoiceRows, statements: statementRows, partners: partnerRows, documents: documentRows, partnerLink: has("reports.financial.view") };
}

/** The job's rule card: routes, dated terms and fees, and the fee types to choose from. Customer prices only with profit.view. */
export async function jobRuleCard(db: Db, actor: Actor, jobId: string) {
  requirePermission(actor, "jobs.view");
  const card = await loadRuleCard(db, actor.companyId, jobId);
  const showProfit = can(actor, "profit.view");
  const terms = showProfit ? card.terms : card.terms.map((t) => ({ ...t, customerPrice: null, customerAllowance: null, customerFinePrice: null, customerDemurrageRate: "0" }));
  return { ...card, terms, showProfit, canManage: can(actor, "job_terms.manage") };
}

/** The live trip view (one job, or every job). The customer side and margins are removed for people without profit.view. */
export async function jobTripsLive(db: Db, actor: Actor, filters: TripFilters) {
  requirePermission(actor, "jobs.view");
  const view = await tripLines(db, actor.companyId, filters);
  const showProfit = can(actor, "profit.view");
  if (showProfit) return { ...view, showProfit, canEdit: can(actor, "trips.manage") };
  const hide = (l: TripLine): TripLine => (l.calc ? { ...l, calc: { ...l.calc, customer: { ...l.calc.customer, price: null, revenue: null, total: null }, margin: null } } : l);
  return { ...view, lines: view.lines.map(hide), totals: view.totals.map((t) => ({ ...t, customerTotal: "0", margin: "0", priceTbd: 0 })), showProfit, canEdit: can(actor, "trips.manage") };
}

/** One trip with everything about it: the line, its fees, advances and the change history (who changed what, from what to what). */
export async function tripDetail(db: Db, actor: Actor, tripId: string) {
  requirePermission(actor, "jobs.view");
  const [trip] = await db.select().from(trips).where(and(eq(trips.id, tripId), eq(trips.companyId, actor.companyId)));
  if (!trip) return null;
  const view = await jobTripsLive(db, actor, { jobId: trip.jobId, pageSize: 500 });
  const line = view.lines.find((l) => l.id === tripId) ?? null;
  const history = await tripHistory(db, actor.companyId, tripId);
  const [transporter] = trip.transporterId ? await db.select({ name: businessPartners.name }).from(businessPartners).where(eq(businessPartners.id, trip.transporterId)) : [];
  const waivers = await tripWaivers(db, tripId);
  const fees = await db.select().from(tripFees).where(eq(tripFees.tripId, tripId));
  const deductions = await db.select().from(tripDeductions).where(eq(tripDeductions.tripId, tripId));
  return { trip, line, history, waivers, fees, deductions, transporterName: transporter?.name ?? null, showProfit: view.showProfit, canEdit: view.canEdit && !line?.claim, canReverse: can(actor, "payments.reverse"), canWaive: can(actor, "fines.waive") && !line?.claim && line?.calc?.state === "confirmed" && line.calc.carrier.fine !== "0" };
}

/** A staged sheet with what applying it would do. */
export async function tripImportPreview(db: Db, actor: Actor, importId: string) {
  requirePermission(actor, "trips.manage");
  const imp = await getTripImport(db, actor.companyId, importId);
  const job = await getJob(db, actor.companyId, imp.jobId);
  const card = await loadRuleCard(db, actor.companyId, imp.jobId);
  const plan = imp.status === "staged" ? await planImport(db, actor.companyId, imp.jobId, imp.rows as ImportRow[], card) : null;
  // Advances in the sheet are in the job's currency (the rule card's), not the first cash box's.
  const currency = card.terms.at(-1)?.currency ?? null;
  return { imp, job, plan, rows: imp.rows as ImportRow[], currency };
}

/** Fees the company still has to pay on a job's trips (for "Pay fees"). */
export async function jobUnpaidFees(db: Db, actor: Actor, jobId: string) {
  requirePermission(actor, "jobs.view");
  if (!can(actor, "payments.create")) return [];
  return unpaidFees(db, actor.companyId, jobId);
}

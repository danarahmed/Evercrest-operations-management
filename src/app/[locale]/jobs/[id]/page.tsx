import { Fragment } from "react";
import { eq } from "drizzle-orm";
import { getTranslations, setRequestLocale } from "next-intl/server";
import Link from "next/link";
import { getDb } from "@/db/client";
import { users } from "@/db/schema";
import { Icon } from "@/components/icons";
import { ActionForm } from "@/components/ActionForm";
import { Modal } from "@/components/Modal";
import { Badge, Card, EmptyState, Facts, PageHeader, StatusBadge, Tabs } from "@/components/ui";
import { summarize } from "@/domain/management/history";
import { describe, formatMoney, intlLocale } from "@/lib/format";
import { can } from "@/server/authz";
import { claimCheck, formOptions, jobClaims, jobHistoryView, jobRuleCard, jobTripsLive, jobUnpaidFees, jobWorkspace, tripDetail, jobCustomsData } from "@/server/queries";
import { parseTripFilters } from "@/lib/trip-filters";
import { currentActor } from "@/server/session";
import { Shell } from "../../shell";
import { ActivitiesSection } from "./activities";
import { CostActions, DocumentAction, JobSettingsActions } from "./forms";
import { DeliveriesSection, WorkOrdersSection } from "./operations";
import { RuleCardSection } from "./rules";
import { CustomsSection } from "./customs-section";
import { SettlementSection } from "./settlement";
import { TripsSection } from "./trips";
import { FeeTools } from "./fee-tools";
import { TripDialog } from "./trip-dialog";
import { ClaimsSection } from "./claims";

export const dynamic = "force-dynamic";

type TabKey = "overview" | "rules" | "steps" | "trips" | "customs" | "claims" | "work" | "deliveries" | "money" | "documents" | "history";

/**
 * The job workspace (CLAUDE.md §29): one place for everything about a job.
 * It aggregates the underlying records; only tabs relevant to the job are shown.
 */
export default async function JobPage({ params, searchParams }: { params: Promise<{ locale: string; id: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { locale, id } = await params;
  setRequestLocale(locale);
  const actor = await currentActor(locale);
  const db = getDb();
  const [user] = await db.select().from(users).where(eq(users.id, actor.userId));
  const w = await jobWorkspace(db, actor, id);
  const t = await getTranslations({ locale, namespace: "Job" });
  const st = await getTranslations({ locale, namespace: "JobStatus" });
  const ds = await getTranslations({ locale, namespace: "DocState" });
  const codes = await getTranslations({ locale, namespace: "Codes" });
  const cap = await getTranslations({ locale, namespace: "Setup" });
  const caps = w.job.capabilities as string[];
  const values = w.job.customValues as Record<string, string>;
  const options = await formOptions(db, actor);
  const history = await jobHistoryView(db, actor, id);
  const dtf = new Intl.DateTimeFormat(intlLocale(locale), { dateStyle: "medium", timeStyle: "short" });
  const m = (a: string, c: string) => formatMoney(a, c, locale);
  const open = !["financially_closed", "cancelled"].includes(w.job.status);
  const manage = open && can(actor, "jobs.manage");
  const showMoney = !!w.profitability;
  const transport = caps.includes("transportation");
  const sp = await searchParams;
  const filters = parseTripFilters(sp, id);
  const live = transport || w.trips.length > 0 ? await jobTripsLive(db, actor, filters) : null;
  const card = transport ? await jobRuleCard(db, actor, id) : null;
  const claimsData = transport && sp.tab === "claims" ? await jobClaims(db, actor, id) : null;
  const customsData = transport && sp.tab === "customs" ? await jobCustomsData(db, actor, id) : null;
  // The New claim step: the manifests typed are checked before anything is created.
  const draftManifests = typeof sp.m === "string" ? sp.m : "";
  const claimDraft = claimsData && typeof sp.claimant === "string" && draftManifests
    ? (() => {
        const name = sp.claimant.trim();
        const known = [...options.transporters, ...options.drivers].find((x) => x.name === name);
        return { claimantId: known?.id ?? "", claimantName: name, manifests: draftManifests, bringing: (Array.isArray(sp.bring) ? sp.bring : sp.bring ? [sp.bring] : []) as string[], claimDate: typeof sp.claimDate === "string" && sp.claimDate ? sp.claimDate : new Date().toISOString().slice(0, 10), feeReceipts: sp.rc === "1" };
      })()
    : null;
  const check = claimDraft && claimsData ? await claimCheck(db, actor, { jobId: id, manifests: claimDraft.manifests.split(/[\n,;،]+/).map((x) => x.trim()).filter(Boolean), bringing: claimDraft.bringing, feeReceipts: claimDraft.feeReceipts }) : null;
  const tripParam = typeof sp.trip === "string" ? sp.trip : null;
  const detail = tripParam && tripParam !== "new" ? await tripDetail(db, actor, tripParam) : null;

  const tabs: { key: TabKey; label: string; show: boolean; count?: number }[] = [
    { key: "overview", label: t("tabOverview"), show: true },
    { key: "steps", label: t("tabSteps"), show: w.activities.length > 0 || manage, count: w.activities.filter((a) => a.a.status === "open").length },
    { key: "trips", label: t("tabTrips"), show: !!live, count: w.trips.length },
    { key: "rules", label: t("tabRules"), show: !!card, count: card?.terms.length ? undefined : 0 },
    { key: "customs", label: t("tabCustoms"), show: transport },
    { key: "claims", label: t("tabClaims"), show: transport && (can(actor, "claims.manage") || w.trips.length > 0) },
    { key: "work", label: t("tabWork"), show: caps.includes("field_work"), count: w.workOrders.length },
    { key: "deliveries", label: t("tabDeliveries"), show: caps.includes("products"), count: w.deliveries.length },
    { key: "money", label: t("tabMoney"), show: showMoney },
    { key: "documents", label: t("tabDocuments"), show: w.documents.length > 0 || options.documentTypes.length > 0, count: w.documents.filter((d) => d.state === "missing").length },
    { key: "history", label: t("tabHistory"), show: true },
  ];
  const shown = tabs.filter((x) => x.show);
  const tab = (shown.find((x) => x.key === sp.tab)?.key ?? "overview") as TabKey;
  const base = `/${locale}/jobs/${id}`;
  const nextText = w.nextAction ? describe(codes, w.nextAction.code, w.nextAction.params, w.nextAction.text, locale) : null;
  const toComplete = w.blockers.filter((b) => b.blocks === "completed");
  const toClose = w.blockers.filter((b) => b.blocks === "financially_closed");

  // Expected from the trips (live, every trip of the job), next to what the books hold so far.
  const expected = showMoney && transport && (tab === "overview" || tab === "money") ? (await jobTripsLive(db, actor, parseTripFilters({}, id))).totals : [];
  const profitCard = showMoney && (
    <Card title={t("profit")} icon="trendingUp" flush>
      {expected.length > 0 && (
        <div className="table-wrap"><table className="dense">
          <tbody>
            <tr className="row-group"><td colSpan={2}><strong>{t("expectedTitle")}</strong> <span className="muted small">· {t("expectedHelp")}</span></td></tr>
            {expected.map((e) => {
              const margin = Number(e.customerTotal) ? ((Number(e.margin) / Number(e.customerTotal)) * 100).toFixed(1) : null;
              return (
                <Fragment key={`x${e.currency}`}>
                  <tr><td>{t("expectedRevenue", { currency: e.currency })}{e.priceTbd > 0 && <span className="warn small"> · {t("expectedPriceTbd", { count: e.priceTbd })}</span>}</td><td className="num">{m(e.customerTotal, e.currency)}</td></tr>
                  <tr><td>{t("expectedCarriersFees")}</td><td className="num">−{m(String(Number(e.cost) - Number(e.customs ?? "0")), e.currency)}</td></tr>
                  {e.customs && e.customs !== "0" && <tr><td>{t("expectedCustoms")}</td><td className="num">−{m(e.customs, e.currency)}</td></tr>}
                  <tr className="net"><td><strong>{t("expectedMargin")}</strong>{margin && <span className="muted small"> · {t("marginPct", { pct: margin })}</span>}{e.estimatedTrips > 0 && <span className="muted small"> · {t("expectedEstimated", { count: e.estimatedTrips })}</span>}</td>
                    <td className={`num ${e.margin.startsWith("-") ? "neg" : "money-pos"}`}><strong>{m(e.margin, e.currency)}</strong></td></tr>
                </Fragment>
              );
            })}
            <tr className="row-group"><td colSpan={2}><strong>{t("booksTitle")}</strong> <span className="muted small">· {t("booksHelp")}</span></td></tr>
          </tbody>
        </table></div>
      )}
      {w.profitability!.length === 0 ? <EmptyState icon="chart" title={t("noMoney")} /> : (
        <div className="table-wrap"><table className="dense">
          <tbody>{w.profitability!.map((p) => (
            <Fragment key={p.currency}>
              <tr className="row-group"><td colSpan={2}><strong>{p.currency}</strong></td></tr>
              {p.lines.filter((l) => l.type === "income").map((l) => <tr key={`i${l.code}`}><td><span className="ltr muted">{l.code}</span> {l.name}</td><td className="num">{m(l.amount, p.currency)}</td></tr>)}
              <tr><td><strong>{t("revenue")}</strong></td><td className="num"><strong>{m(p.revenue, p.currency)}</strong></td></tr>
              {p.lines.filter((l) => l.type === "expense").map((l) => <tr key={`e${l.code}`}><td><span className="ltr muted">{l.code}</span> {l.name}</td><td className="num">−{m(l.amount, p.currency)}</td></tr>)}
              <tr><td><strong>{t("costs")}</strong></td><td className="num"><strong>−{m(p.costs, p.currency)}</strong></td></tr>
              <tr className="net"><td><strong>{t("profitCol")}</strong>{p.revenue !== "0" && <span className="muted small"> · {t("marginPct", { pct: ((Number(p.profit) / Number(p.revenue)) * 100).toFixed(1) })}</span>}</td>
                <td className={`num ${p.profit.startsWith("-") ? "neg" : "money-pos"}`}><strong>{m(p.profit, p.currency)}</strong></td></tr>
            </Fragment>
          ))}</tbody>
        </table></div>
      )}
    </Card>
  );

  return (
    <Shell permissions={actor.permissions} locale={locale} userName={user.displayName} path={`/jobs/${id}`} crumb={w.job.jobNo} wide>
      <PageHeader
        back={{ href: `/${locale}/jobs`, label: t("backToJobs") }}
        eyebrow={<><span className="ltr">{w.job.jobNo}</span><span>·</span><span>{w.meta.type}</span><StatusBadge status={w.job.status} label={st(w.job.status)} /></>}
        title={w.job.name}
        subtitle={<>{w.customer}{w.meta.projectCode && <> · {w.meta.projectCode} {w.meta.project}</>}</>}
        actions={manage && <JobSettingsActions locale={locale} jobId={w.job.id} capabilities={caps} fields={w.fields} values={values} budget={{ amount: w.job.budgetAmount, currency: w.job.budgetCurrency }} />}
      />

      {nextText && (
        <div className={`banner${w.job.status === "completed" && !toClose.length ? " success" : ""}`}>
          <Icon name="flag" />
          <div>
            <div className="banner-label">{t("nextAction")}</div>
            <div>{nextText}</div>
          </div>
        </div>
      )}

      <Tabs active={tab} items={shown.map((x) => ({ key: x.key, label: x.label, count: x.count, href: x.key === "overview" ? base : `${base}?tab=${x.key}` }))} />

      {tab === "overview" && (
        <div className="grid side">
          <div>
            <Card title={t("details")} icon="briefcase" actions={manage && (
              <Modal label={t("editTeam")} title={t("editTeam")} variant="ghost" size="sm" small>
                <p className="muted">{t("teamHelp")}</p>
                <ActionForm command="jobs.set_team" locale={locale} idempotencyKey={crypto.randomUUID()} submitLabel={t("saveTeam")}>
                  <input type="hidden" name="jobId" value={w.job.id} />
                  <label>{t("responsible")}<select name="responsibleUserId" required defaultValue={w.job.responsibleUserId}>{options.users.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}</select></label>
                  <fieldset className="checks"><legend>{t("team")}</legend>
                    {options.users.map((u) => <label key={u.id} className="check"><input type="checkbox" name="memberUserIds[]" value={u.id} defaultChecked={w.team.some((x) => x.id === u.id)} />{u.name}</label>)}
                  </fieldset>
                </ActionForm>
              </Modal>
            )}>
              <Facts cols items={[
                [t("customer"), w.customer],
                [t("type"), w.meta.type],
                [t("responsible"), w.meta.responsible],
                [t("team"), w.team.length ? w.team.map((x) => x.name).join(", ") : null],
                [t("started"), w.job.startDate],
                [t("project"), w.meta.projectCode && `${w.meta.projectCode} · ${w.meta.project}`],
                [t("contract"), w.meta.contract && `${w.meta.contract} · ${w.meta.contractTitle}`],
                [t("budget"), w.job.budgetAmount && w.job.budgetCurrency && m(w.job.budgetAmount, w.job.budgetCurrency)],
                ...w.fields.map((f) => [f.label, values[f.key] ?? (f.required ? <span className="neg">{t("missing")}</span> : null)] as [string, React.ReactNode]),
              ]} />
              {w.job.description && <><div className="divider" /><p>{w.job.description}</p></>}
              <div className="divider" />
              <div className="small muted" style={{ marginBlockEnd: 6 }}>{t("parts")}</div>
              <div className="chips">{caps.map((c) => <span key={c} className="chip">{cap(`cap_${c}`)}</span>)}</div>
            </Card>
            {profitCard}
          </div>
          <div>
            <Card title={t("whatRemains")} icon="clipboard" flush>
              {w.blockers.length === 0 ? <EmptyState icon="checkCircle" title={t("nothingRemains")} /> : (
                <ul className="alerts">
                  {[...toComplete, ...toClose].map((b, i) => (
                    <li key={i} className={b.blocks === "completed" ? "warning" : "info"}>
                      <span className="alert-icon"><Icon name={b.blocks === "completed" ? "alert" : "info"} size={15} /></span>
                      <div>
                        <div>{describe(codes, b.code, b.params ?? {}, b.action, locale)}</div>
                        <div className="small muted">{b.blocks === "completed" ? t("blocksCompletion") : t("blocksClose")}</div>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </Card>
            {w.activities.length > 0 && (
              <Card title={t("tabSteps")} icon="list" actions={<Link href={`${base}?tab=steps`} className="btn ghost sm">{t("open")}<Icon name="chevronRight" size={14} /></Link>}>
                <div className="progress" style={{ marginBlockEnd: 8 }}><span style={{ width: `${Math.round((w.activities.filter((a) => a.a.status !== "open").length / w.activities.length) * 100)}%` }} /></div>
                <div className="small muted">{t("stepsDone", { done: w.activities.filter((a) => a.a.status !== "open").length, total: w.activities.length })}</div>
              </Card>
            )}
          </div>
        </div>
      )}

      {tab === "steps" && <ActivitiesSection locale={locale} jobId={w.job.id} activities={w.activities} users={options.users} editable={manage} />}

      {tab === "rules" && card && <RuleCardSection locale={locale} jobId={w.job.id} card={card} units={options.units} expenseAccounts={options.expenseAccounts} />}

      {tab === "trips" && live && (
        <>
          <TripsSection
            locale={locale}
            basePath={base}
            baseParams={{ tab: "trips" }}
            view={live}
            filters={filters}
            jobId={w.job.id}
            showJob={false}
            moneyAccounts={options.moneyAccounts}
            advancesEnabled={caps.includes("advances")}
            currency={card?.terms.at(-1)?.currency ?? null}
            canImport={open && can(actor, "trips.manage")}
            actions={<>
              {open && <FeeTools locale={locale} jobId={w.job.id} feeTypes={options.feeTypes} unpaid={await jobUnpaidFees(db, actor, w.job.id)} moneyAccounts={options.moneyAccounts} canAdd={can(actor, "trips.manage")} canPay={can(actor, "payments.create")} />}
              {open && can(actor, "trips.manage") && <Link href={`${base}?tab=trips&trip=new`} className="btn primary"><Icon name="plus" size={16} />{t("newTrip")}</Link>}
            </>}
          />
          {(tripParam === "new" || detail) && (
            <TripDialog locale={locale} jobId={w.job.id} detail={detail} closeHref={`${base}?tab=trips`} options={options} routes={card?.routes ?? []} advancesEnabled={caps.includes("advances")} canEdit={open && can(actor, "trips.manage") && !detail?.line?.claim} />
          )}
          {/* The first draft's per-trip settlement and price-list invoice: only on old jobs without a rule card (claims replace it; invoicing from the rule card comes with step 5). */}
          {!card?.terms.length && <SettlementSection locale={locale} jobId={w.job.id} trips={w.trips} canSettle={can(actor, "settlements.create")} canBill={can(actor, "billing.create") && caps.includes("billing")} />}
        </>
      )}

      {tab === "customs" && customsData && card && <CustomsSection locale={locale} jobId={w.job.id} unit={card.terms[0]?.unit ?? "MT"} data={customsData} routes={card.routes} moneyAccounts={options.moneyAccounts} />}

      {tab === "claims" && claimsData && <ClaimsSection locale={locale} basePath={base} data={claimsData} options={options} check={check} draft={claimDraft} />}

      {tab === "work" && <WorkOrdersSection locale={locale} jobId={w.job.id} rows={w.workOrders} contractors={options.contractors} editable={manage} />}

      {tab === "deliveries" && <DeliveriesSection locale={locale} jobId={w.job.id} rows={w.deliveries} products={options.products} units={options.units} editable={manage} canBill={can(actor, "billing.create") && caps.includes("billing")} />}

      {tab === "money" && showMoney && (
        <>
          <div className="stack">
            {profitCard}
            <Card title={t("breakdown")} icon="chart" flush>
              {!w.breakdown?.length ? <EmptyState icon="chart" title={t("noMoney")} /> : (
                <div className="table-wrap"><table>
                  <thead><tr><th>{t("account")}</th><th className="num">{t("revenue")}</th><th className="num">{t("costs")}</th></tr></thead>
                  <tbody>{w.breakdown.map((b) => (
                    <tr key={`${b.code}${b.currency}`}>
                      <td>{b.code} · {b.name} <span className="muted small">{b.currency}</span></td>
                      <td className="num">{b.type === "income" ? m(b.amount, b.currency) : ""}</td>
                      <td className="num">{b.type === "expense" ? m(b.amount, b.currency) : ""}</td>
                    </tr>
                  ))}</tbody>
                </table></div>
              )}
            </Card>
          </div>
          <Card
            title={t("transactions")}
            icon="receipt"
            flush
            actions={open && caps.includes("expenses") && can(actor, "payments.create") && <CostActions locale={locale} jobId={w.job.id} jobNo={w.job.jobNo} options={options} />}
          >
            {!w.transactions || (w.transactions.expenses.length + w.transactions.bills.length + w.transactions.invoices.length === 0) ? <EmptyState icon="receipt" title={t("noTransactions")} /> : (
              <div className="table-wrap"><table>
                <thead><tr><th>{t("txDate")}</th><th>{t("txType")}</th><th>{t("txNumber")}</th><th>{t("txDetail")}</th><th>{t("txParty")}</th><th className="num">{t("txAmount")}</th></tr></thead>
                <tbody>
                  {w.transactions.invoices.map((x) => (
                    <tr key={x.id} className={x.status !== "posted" ? "muted" : ""}>
                      <td>{x.date}</td><td><Badge tone="success" plain>{t("txInvoice")}</Badge></td><td className="ltr"><Link href={`/${locale}/finance/invoices/${x.id}`}>{x.no}</Link></td><td>—</td><td>{x.partner}</td>
                      <td className="num money-pos">{m(x.amount, x.currency)}</td>
                    </tr>
                  ))}
                  {w.transactions.bills.map((x) => (
                    <tr key={x.id} className={x.status !== "posted" ? "muted" : ""}>
                      <td>{x.date}</td><td><Badge tone="warning" plain>{t("txBill")}</Badge></td><td className="ltr"><Link href={`/${locale}/finance/invoices/${x.id}`}>{x.no}</Link></td><td>—</td><td>{x.partner}</td>
                      <td className="num">{m(`-${x.amount}`, x.currency)}</td>
                    </tr>
                  ))}
                  {w.transactions.expenses.map((x) => (
                    <tr key={x.id} className={x.status !== "posted" ? "muted" : ""}>
                      <td>{x.date}</td><td><Badge plain>{t("txExpense")}</Badge></td><td className="ltr">{x.no}</td><td className="wrap">{x.account}{x.notes ? ` · ${x.notes}` : ""}{x.reference ? ` (${x.reference})` : ""}</td><td>{x.partner ?? "—"}</td>
                      <td className="num">{m(`-${x.amount}`, x.currency)}</td>
                    </tr>
                  ))}
                </tbody>
              </table></div>
            )}
          </Card>
        </>
      )}

      {tab === "documents" && (
        <Card title={t("documents")} icon="file" flush actions={open && can(actor, "documents.record") && <DocumentAction locale={locale} jobId={w.job.id} tripList={w.trips.map((x) => x.trip)} options={options} />}>
          {w.documents.length === 0 ? <EmptyState icon="file" title={t("noDocumentsRequired")} /> : (
            <div className="table-wrap"><table>
              <thead><tr><th>{t("document")}</th><th>{t("for")}</th><th>{t("state")}</th><th /></tr></thead>
              <tbody>{w.documents.map((d) => {
                const pending = w.papersPending.includes(`${d.documentTypeId}:${d.target.id}`);
                const excusable = open && can(actor, "documents.record") && ["missing", "rejected", "expired"].includes(d.state);
                return (
                <tr key={`${d.documentTypeId}-${d.target.id}`}>
                  <td><strong>{d.documentType}</strong></td><td className="ltr">{d.target.label}</td>
                  <td><StatusBadge status={d.state} label={ds(d.state)} /></td>
                  <td className="actions-cell">{pending ? <Badge tone="warning">{t("paperNotComingPending")}</Badge> : excusable && (
                    <Modal label={t("paperNotComing")} title={<>{t("paperNotComing")} · {d.documentType} · <span className="ltr">{d.target.label}</span></>} variant="ghost" size="sm" small>
                      <p className="muted">{t("paperNotComingHelp")}</p>
                      <ActionForm approvalOnly command="documents.waive" locale={locale} idempotencyKey={crypto.randomUUID()} submitLabel={t("paperNotComingSubmit")} summary={`${d.documentType} · ${d.target.label} · ${w.job.jobNo}`}>
                        <input type="hidden" name="documentTypeId" value={d.documentTypeId} />
                        <input type="hidden" name="entityType" value={d.target.type} />
                        <input type="hidden" name="entityId" value={d.target.id} />
                        <label>{t("paperNotComingReason")}<input name="reason" required minLength={3} /></label>
                      </ActionForm>
                    </Modal>
                  )}</td>
                </tr>
              );})}</tbody>
            </table></div>
          )}
        </Card>
      )}

      {tab === "history" && (
        <Card title={t("history")} icon="history" flush>
          {history.length === 0 ? <EmptyState icon="history" title={t("noHistory")} /> : (
            <div className="table-wrap"><table className="dense">
              <thead><tr><th>{t("when")}</th><th>{t("who")}</th><th>{t("what")}</th><th>{t("detail")}</th></tr></thead>
              <tbody>{history.map(({ e, by }) => (
                <tr key={e.id}>
                  <td>{dtf.format(e.createdAt)}</td><td>{by ?? "—"}</td><td className="ltr">{e.action}</td>
                  <td className="wrap muted" dir="auto">{summarize(e.after)}{e.reason ? <div><em>{e.reason}</em></div> : null}</td>
                </tr>
              ))}</tbody>
            </table></div>
          )}
        </Card>
      )}
    </Shell>
  );
}

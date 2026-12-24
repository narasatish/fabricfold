import { redirect } from "next/navigation";
import Link from "next/link";
import { getSession } from "@/lib/auth";
import { staffCan } from "@/lib/perms";
import { db } from "@/lib/db";
import { TopBar } from "@/components/chrome";
import { parsePeriod, computeReport, flagOutlierStaff, OUTLIER_MULTIPLIER, serviceMismatches } from "@/lib/report";
import { fmt } from "@/lib/format";
import { TimeAgo } from "@/components/time-ago";
import { Svg } from "@/components/icons";
import ReportsControls, { ExpenseButton, EmailReportButton, CloseDayButton, RefundApprovalRow } from "./_components/ReportsClient";

export default async function StaffReportsPage({ searchParams }: { searchParams: Promise<Record<string, string>> }) {
  const sp = await searchParams;
  const s = await getSession();
  if (!s || s.mode !== "staff") redirect("/login");
  /* Money reports are a named tool, not a staff birthright: Counter staff
     see the queue, not the revenue. The owner grants exceptions per person.
     (Found alongside a perf pass: this used to fetch the SAME staff row
     twice under two different names, `me` then `staff` — one real,
     avoidable round trip.) */
  const staff = await db.staff.findUnique({ where: { id: s.staffId } });
  if (!staff) redirect("/login");
  if (!staffCan(staff, "reports")) redirect("/s");

  /* A campus-scoped staffer's own campus always wins (computeReport already
     enforces this). An Owner (collegeId null) previously had NO way to view
     just one campus's report — company-wide was the only option, with the
     "properly scoped" comment below only ever applying to non-Owner staff.
     `?c=<collegeId>` lets an Owner pick one; "all"/absent stays company-wide. */
  const ownerColleges = staff.collegeId ? [] : await db.college.findMany({ where: { active: true }, select: { id: true, name: true }, orderBy: { name: "asc" } });
  const selectedCollegeId = staff.collegeId ?? (sp.c && ownerColleges.some((c) => c.id === sp.c) ? sp.c : null);

  const period = parsePeriod(sp);
  const istDate = new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
  const N = (x: unknown) => Number(x || 0);
  const now = Date.now();
  const weekMs = 7 * 86_400_000;

  /* Found in the same perf pass: this whole page used to run roughly a
     dozen reads one after another — this is the HEAVIEST screen in the
     app (computeReport alone touches several tables) and it re-renders on
     a timer. None of these depend on each other's results, only on
     `selectedCollegeId`/`period`/`staff.role`, already known — batched
     into one Promise.all. The two genuinely dependent follow-ups
     (pendingRefundStudents needs `pendingRefunds`; activityLog needs
     `staffList`) stay as their own, much shorter, second wave. */
  const [r, dayClose, staffList, pendingRefunds, allPayments, perStudent, payAgg, activeSubs, cfgRow, mismatches] = await Promise.all([
    computeReport(period, selectedCollegeId),
    db.dayClose.findUnique({ where: { date_collegeId: { date: istDate, collegeId: selectedCollegeId ?? "" } } }),
    db.staff.findMany(selectedCollegeId ? { where: { collegeId: selectedCollegeId } } : undefined),
    /* Pending large-refund approvals (owner request 2026-10-22) — Admin/Owner
       only (role >= 3), same bar as approveRefundRequest/rejectRefundRequest
       themselves enforce server-side; this is purely a visibility gate, the
       real one lives in lib/actions/orders.ts. */
    staff.role >= 3
      ? db.refundRequest.findMany({
          where: { status: "pending", ...(selectedCollegeId ? { collegeId: selectedCollegeId } : {}) },
          orderBy: { createdAt: "asc" },
        })
      : Promise.resolve([]),
    // analytics — 8-week revenue bars, repeat rate, subscriber split
    // Unlike computeReport() (properly scoped), these ran company-wide
    // regardless of the viewing staff member's own campus — a campus-scoped
    // Manager reading "repeat customer rate" was actually seeing every
    // campus's number, silently mixed into what looks like their own
    // report on the same page.
    db.payment.findMany({
      where: { at: { gte: new Date(now - 8 * weekMs) }, ...(selectedCollegeId ? { collegeId: selectedCollegeId } : {}) },
    }),
    /* Two numbers used to cost one row per ORDER EVER RECORDED.

       This page re-renders on a timer, so at 50,000 orders it was
       re-reading 50,000 rows every few seconds to display a percentage and
       a total. groupBy returns one row per STUDENT instead (bounded by
       enrolment, not by history), and the revenue total comes back as a
       single aggregate. Same arithmetic, same answers — pinned by a test
       that runs both ways over the same data and compares.

       Prisma aggregates rather than raw SQL on purpose: the money suite
       still has a SQLite fallback, and `count(*) FILTER (...)` is
       Postgres-only. */
    db.order.groupBy({ by: ["studentId"], _count: { _all: true }, where: selectedCollegeId ? { collegeId: selectedCollegeId } : undefined }),
    db.order.aggregate({ _sum: { total: true }, where: { usedCycle: false, paid: true, ...(selectedCollegeId ? { collegeId: selectedCollegeId } : {}) } }),
    db.subscription.count({ where: { active: true, ...(selectedCollegeId ? { student: { collegeId: selectedCollegeId } } : {}) } }),
    db.appConfig.findUniqueOrThrow({ where: { id: "main" } }),
    serviceMismatches(selectedCollegeId),
  ]);
  const byId = (id: string) => staffList.find((x) => x.id === id)?.name || id;

  const [pendingRefundStudents, activityLog] = await Promise.all([
    pendingRefunds.length
      ? db.student.findMany({ where: { id: { in: pendingRefunds.map((p) => p.studentId) } }, select: { id: true, name: true } })
      : Promise.resolve([]),
    /* Staff activity — refunds, paid-order cancellations, and compensation,
       grouped by who did it. Not a fraud finding on its own: a Manager who
       handles 200 orders a week will always show more refunds than someone
       on 20. It's a visibility tool — the owner can't watch every counter in
       person, and today the only way to notice "one staff member refunds/
       comps far more than everyone else on the same shift" was reading the
       raw AuditLog by hand. AuditLog has no collegeId column, so campus
       scoping goes through staffList's ids (already scoped above) instead. */
    db.auditLog.findMany({
      where: {
        action: { in: ["Refund", "Cancel order", "Compensation"] },
        ...(period.from ? { at: { gte: period.from, ...(period.to ? { lt: period.to } : {}) } } : {}),
        ...(selectedCollegeId ? { by: { in: staffList.map((s) => s.id) } } : {}),
      },
      orderBy: { at: "desc" },
    }),
  ]);
  const studentNameById = (id: string) => pendingRefundStudents.find((s2) => s2.id === id)?.name || id;

  const weeks = Array.from({ length: 8 }, (_, i) => {
    const from = now - (8 - i) * weekMs, to = now - (7 - i) * weekMs;
    return allPayments.filter((p) => p.at.getTime() >= from && p.at.getTime() < to && N(p.amount) > 0).reduce((s2, p) => s2 + N(p.amount), 0);
  });
  const maxWeek = Math.max(1, ...weeks);
  const repeatRate = perStudent.length
    ? Math.round((perStudent.filter((g) => g._count._all >= 2).length / perStudent.length) * 100)
    : 0;
  const payRevenue = N(payAgg._sum.total);
  const plan = cfgRow.plan as { price: number };
  const subRevenueApprox = activeSubs * plan.price;
  const cohortPct = subRevenueApprox + payRevenue > 0 ? Math.round((subRevenueApprox / (subRevenueApprox + payRevenue)) * 100) : 0;

  const AMOUNT_RE = /₹([\d,]+(?:\.\d+)?)/;
  type ActivityRow = { staffId: string; name: string; refunds: number; refundAmt: number; cancels: number; comps: number; compAmt: number };
  const activityById = new Map<string, ActivityRow>();
  for (const row of activityLog) {
    if (!activityById.has(row.by)) {
      activityById.set(row.by, { staffId: row.by, name: byId(row.by), refunds: 0, refundAmt: 0, cancels: 0, comps: 0, compAmt: 0 });
    }
    const a = activityById.get(row.by)!;
    const amt = Number((row.detail.match(AMOUNT_RE)?.[1] || "0").replace(/,/g, ""));
    if (row.action === "Refund") { a.refunds++; a.refundAmt += amt; }
    else if (row.action === "Cancel order") a.cancels++;
    else if (row.action === "Compensation") { a.comps++; a.compAmt += amt; }
  }
  const staffActivity = [...activityById.values()].sort(
    (x, y) => (y.refunds + y.cancels + y.comps) - (x.refunds + x.cancels + x.comps),
  );
  const outlierStaffIds = flagOutlierStaff(staffActivity);

  const qs = (over: Record<string, string>) => {
    const params = new URLSearchParams({ p: period.kind, ...(sp.d ? { d: sp.d } : {}), ...(sp.m ? { m: sp.m } : {}), ...(sp.y ? { y: sp.y } : {}), ...(selectedCollegeId ? { c: selectedCollegeId } : {}), ...over });
    return params.toString();
  };

  const white = { color: "rgba(255,255,255,.75)" };

  return (
    <div className="screen">
      <TopBar title="Reports" sub={period.label} />
      {/* No refresher here on purpose: app/s/layout.tsx already mounts one for
          every staff screen. A second timer refreshed nothing sooner — it just
          re-ran this page's queries about three times per 20 seconds instead
          of two, and this is the page whose queries are the heaviest. */}
      <div className="pad">
        <ReportsControls period={period.kind} d={sp.d} m={sp.m} y={sp.y} colleges={ownerColleges} collegeId={selectedCollegeId ?? "all"} />

        {/* Collections hero — fixed dark surface in BOTH themes */}
        <div className="card pad mt16" style={{ background: "#10201b", color: "#fff", border: "none" }}>
          <div style={{ fontSize: "11.5px", letterSpacing: ".05em", ...white }}>TOTAL RECEIVED · {period.label.toUpperCase()}</div>
          <div className="big-num mt8">{fmt(r.total)}</div>
          <div style={{ height: 1, background: "rgba(255,255,255,.14)", margin: "13px 0" }} />
          <div className="kv" style={white}><span>Cash</span><span className="mono">{fmt(r.cash)}</span></div>
          <div className="kv" style={white}><span>UPI / account</span><span className="mono">{fmt(r.upi)}</span></div>
          <div className="kv" style={white}><span>Credits redeemed</span><span className="mono">{fmt(r.credit)}</span></div>
          <div className="kv" style={white}><span>Refunds</span><span className="mono">−{fmt(r.refunds)}</span></div>
          <div className="kv" style={white}><span>Cash payouts</span><span className="mono">−{fmt(r.cashOut)}</span></div>
        </div>

        {/* Exports */}
        <div className="sec-title mt20">Excel exports</div>
        <div className="row gap8 wrap">
          <a className="btn xs sec" href={`/api/export/xlsx?${qs({ type: "full" })}`}>Full report</a>
          <a className="btn xs sec" href={`/api/export/xlsx?${qs({ type: "transactions" })}`}>Transactions</a>
          <a className="btn xs sec" href={`/api/export/xlsx?${qs({ type: "gst" })}`}>GST invoices</a>
          <a className="btn xs sec" href={`/api/export/xlsx?${qs({ type: "expenses" })}`}>Expenses</a>
        </div>

        {/* Cash drawer (day view) */}
        {period.kind === "day" && (
          <>
            <div className="between mt20" style={{ padding: "0 4px 10px" }}>
              <span className="sec-title" style={{ padding: 0 }}>Cash drawer</span>
              {staff.role >= 2 && <CloseDayButton collegeId={selectedCollegeId} expected={r.expectedDrawer} closed={!!dayClose} variance={dayClose ? N(dayClose.variance) : undefined} />}
            </div>
            <div className="card pad">
              <div className="kv"><span className="k">Opening float</span><span className="mono">{fmt(r.openingFloat)}</span></div>
              <div className="kv"><span className="k">Cash received</span><span className="mono">{fmt(r.cash)}</span></div>
              <div className="kv"><span className="k">Cash refunds</span><span className="mono">−{fmt(r.cashRefunds)}</span></div>
              <div className="kv"><span className="k">Cash payouts</span><span className="mono">−{fmt(r.cashOut)}</span></div>
              <div className="kv"><span className="k">Cash expenses</span><span className="mono">−{fmt(r.cashExpenses)}</span></div>
              <div className="kv total"><span>Expected in drawer</span><span className="mono">{fmt(r.expectedDrawer)}</span></div>
            </div>
          </>
        )}

        {/* Cash collected, by staff — fraud-tightening pass 2026-11. The
            drawer total above says whether cash is short; this says whose
            shift it's short on. Payment.recordedBy is only populated going
            forward (see lib/report.ts cashByStaff), so "Unattributed" will
            include a student's own online payment as well as anything
            recorded before this column existed — not itself suspicious. */}
        {r.cashByStaff.length > 0 && (
          <>
            <div className="sec-title mt20">Cash collected, by staff</div>
            <div className="card pad">
              {r.cashByStaff.map((c) => (
                <div key={c.id} className="kv">
                  <span className="k">{c.name}</span>
                  <span className="mono">{fmt(c.amount)}</span>
                </div>
              ))}
            </div>
          </>
        )}

        {/* Pending large-refund approvals — Admin/Owner only */}
        {pendingRefunds.length > 0 && (
          <>
            <div className="sec-title mt20">Refunds awaiting your approval ({pendingRefunds.length})</div>
            {pendingRefunds.map((p) => (
              <RefundApprovalRow
                key={p.id}
                id={p.id}
                orderTag={p.orderId.slice(-4)}
                studentName={studentNameById(p.studentId)}
                amount={Number(p.amount)}
                via={p.via}
                reason={p.reason}
                requestedByName={byId(p.requestedBy)}
              />
            ))}
          </>
        )}

        {/* Staff activity — refunds / cancellations / compensation by who did it */}
        {staffActivity.length > 0 && (
          <>
            <div className="sec-title mt20">Staff activity — refunds, cancels &amp; compensation</div>
            <div className="card pad">
              <div className="muted mb8" style={{ fontSize: "12px" }}>
                Not a verdict on its own — a busier counter naturally shows more. Worth a look when one name stands well above the rest.
              </div>
              {staffActivity.map((a) => {
                const flagged = outlierStaffIds.has(a.staffId);
                return (
                  <div key={a.staffId} className="kv" style={{ alignItems: "flex-start", ...(flagged ? { background: "var(--amber-soft)", borderRadius: 8, padding: "6px 8px", margin: "-6px -8px" } : {}) }}>
                    <span className="k">
                      {a.name}
                      {flagged && (
                        <span className="pill amber" style={{ marginLeft: 8, fontSize: "10.5px", padding: "2px 7px" }} title={`At least ${OUTLIER_MULTIPLIER}x the team average this period`}>
                          ⚠ above average
                        </span>
                      )}
                    </span>
                    <span className="mono" style={{ textAlign: "right", fontSize: "12.5px" }}>
                      {a.refunds > 0 && <div>{a.refunds} refund{a.refunds === 1 ? "" : "s"} · {fmt(a.refundAmt)}</div>}
                      {a.cancels > 0 && <div>{a.cancels} paid cancel{a.cancels === 1 ? "" : "s"}</div>}
                      {a.comps > 0 && <div>{a.comps} comp{a.comps === 1 ? "" : "s"} · {fmt(a.compAmt)}</div>}
                    </span>
                  </div>
                );
              })}
            </div>
          </>
        )}

        {/* Service mismatches — a free cycle burned for a service the
            student's current plan doesn't include (e.g. Wash & Iron given
            free to a Bronze/Wash-only student). Safety net for the
            off-plan-service warning staff see on the walk-in order screen,
            in case it's missed. Last 30 days; see serviceMismatches() for
            the "current buckets, not historical" caveat. */}
        {mismatches.length > 0 && (
          <>
            <div className="sec-title mt20">Service mismatches — last 30 days</div>
            <div className="card pad">
              <div className="muted mb8" style={{ fontSize: "12px" }}>
                A free plan cycle was used for a service that student&apos;s current plan doesn&apos;t include. Worth a quick check with the counter.
              </div>
              {mismatches.map((m) => (
                <div key={m.orderId} className="kv" style={{ alignItems: "flex-start", background: "var(--amber-soft)", borderRadius: 8, padding: "6px 8px", margin: "-6px -8px 6px" }}>
                  <span className="k">
                    {m.studentName} <span className="muted" style={{ fontSize: "11.5px" }}>({m.collegeName} · {m.plan})</span>
                  </span>
                  <span className="mono" style={{ textAlign: "right", fontSize: "12.5px" }}>
                    {m.service}
                  </span>
                </div>
              ))}
            </div>
          </>
        )}

        {/* Tax & GST */}
        <div className="sec-title mt20">Tax &amp; GST</div>
        <div className="card pad">
          <div className="kv"><span className="k">Taxable value (account only)</span><span className="mono">{fmt(r.taxable)}</span></div>
          <div className="kv"><span className="k">GST collected</span><span className="mono">{fmt(r.gstCollected)}</span></div>
          <div className="kv"><span className="k">Credit-note GST</span><span className="mono">−{fmt(r.cnGst)}</span></div>
          <div className="kv total"><span>Net GST payable</span><span className="mono">{fmt(r.netGst)}</span></div>
          <div className="muted mt8" style={{ fontSize: "12px" }}>Cash &amp; credit receipts ({fmt(r.nonGstBucket)}) are outside GST.</div>
        </div>

        {/* Invoice register — every tax document in the period, tap to open */}
        <div className="between mt20" style={{ padding: "0 4px 10px" }}>
          <span className="sec-title" style={{ padding: 0 }}>Invoices</span>
          <span className="pill gray">{r.invoices.length}{r.creditNotes.length ? ` + ${r.creditNotes.length} CN` : ""}</span>
        </div>
        <div className="card pad">
          {r.invoices.length === 0 && r.creditNotes.length === 0 ? (
            <div className="muted center" style={{ fontSize: "13px", padding: "8px 0" }}>No invoices in this period</div>
          ) : (
            <>
              {r.invoices.slice(0, 25).map((inv) => (
                <a key={inv.id} href={`/api/export/invoice/${inv.orderId}`} target="_blank" className="kv" style={{ display: "flex" }}>
                  <span className="k">
                    <span className="mono" style={{ color: "var(--teal-dark)", fontWeight: 600 }}>{inv.number}</span>
                    <span className="muted" style={{ fontSize: 12 }}> · #{inv.orderId.slice(-4)} · {inv.method.toUpperCase()} · <TimeAgo at={inv.at} /></span>
                  </span>
                  <span className="mono">{fmt(N(inv.total))}</span>
                </a>
              ))}
              {r.invoices.length > 25 && (
                <div className="muted center" style={{ fontSize: "12px", padding: "6px 0" }}>+ {r.invoices.length - 25} more — use the Excel export for the full list</div>
              )}
              {r.creditNotes.map((cn) => (
                <div key={cn.id} className="kv">
                  <span className="k">
                    <span className="mono" style={{ color: "var(--red)", fontWeight: 600 }}>{cn.number}</span>
                    <span className="muted" style={{ fontSize: 12 }}> · #{cn.orderId.slice(-4)} · {cn.reason || "credit note"}</span>
                  </span>
                  <span className="mono" style={{ color: "var(--red)" }}>−{fmt(N(cn.total))}</span>
                </div>
              ))}
            </>
          )}
        </div>

        {/* Operations */}
        <div className="sec-title mt20">Operations</div>
        <div className="card pad">
          <div className="kv"><span className="k">Orders received</span><span className="mono">{r.ordersIn}</span></div>
          <div className="kv"><span className="k">Orders completed</span><span className="mono">{r.ordersDone}</span></div>
          <div className="kv"><span className="k">Avg turnaround</span><span className="mono">{r.avgTurnaround.toFixed(1)} h</span></div>
          <div className="kv"><span className="k">Avg rating</span><span className="mono">{r.avgRating ? r.avgRating.toFixed(1) + " ★" : "—"}</span></div>
          <div className="kv"><span className="k">Compensation</span><span className="mono">{r.compCount} · {fmt(r.compCredit + r.compCash)}</span></div>
        </div>

        {/* Analytics */}
        <div className="sec-title mt20">Analytics</div>
        <div className="card pad">
          <div className="label" style={{ marginBottom: 10 }}>Revenue · last 8 weeks</div>
          <div className="row" style={{ alignItems: "flex-end", gap: 6, height: 76 }}>
            {weeks.map((w, i) => (
              <div key={i} className="grow" style={{ background: i === 7 ? "var(--teal)" : "var(--teal-soft)", borderRadius: 6, height: `${Math.max(6, Math.round((w / maxWeek) * 100))}%` }} title={fmt(w)} />
            ))}
          </div>
          <div className="divider" />
          <div className="kv"><span className="k">Repeat customers</span><span className="mono">{repeatRate}%</span></div>
          <div className="kv"><span className="k">Active subscribers</span><span className="mono">{activeSubs}</span></div>
          <div className="label mt12" style={{ marginBottom: 8 }}>Subscriber vs pay-per-use revenue</div>
          <div style={{ display: "flex", height: 12, borderRadius: 6, overflow: "hidden" }}>
            <div style={{ width: `${cohortPct}%`, background: "var(--teal)" }} />
            <div style={{ flex: 1, background: "var(--amber-soft)" }} />
          </div>
          <div className="between mt4" style={{ fontSize: "11.5px" }}>
            <span className="muted">Subscribers {cohortPct}%</span>
            <span className="muted">Pay-per-use {100 - cohortPct}%</span>
          </div>
        </div>

        {/* Expenses & net */}
        <div className="between mt20" style={{ padding: "0 4px 10px" }}>
          <span className="sec-title" style={{ padding: 0 }}>Expenses &amp; net</span>
          {staff.role >= 2 && <ExpenseButton />}
        </div>
        <div className="card pad">
          {r.expenses.length ? (
            r.expenses.map((e) => (
              <div key={e.id} className="kv">
                <span className="k">
                  {e.category}
                  {e.note ? <span className="muted" style={{ fontSize: 12 }}> · {e.note}</span> : null}
                  {e.receiptKey ? <a href={`/api/receipt?key=${encodeURIComponent(e.receiptKey)}`} target="_blank" style={{ color: "var(--teal)", fontSize: 12 }}> · receipt</a> : null}
                </span>
                <span className="mono">−{fmt(N(e.amount))}</span>
              </div>
            ))
          ) : (
            <div className="muted" style={{ fontSize: 13.5 }}>No expenses in this period</div>
          )}
          <div className="kv total"><span>Net (collections − expenses)</span><span className="mono">{fmt(r.net)}</span></div>
        </div>

        {/* Transactions */}
        <div className="sec-title mt20">Transactions</div>
        <div className="list">
          {r.payments.slice(0, 30).map((p) => (
            <div key={p.id} className="list-item">
              <div className="icon-tile" style={{ width: 36, height: 36, background: N(p.amount) < 0 ? "var(--red-soft)" : "var(--teal-soft)", color: N(p.amount) < 0 ? "var(--red)" : "var(--teal-dark)" }}>
                <Svg name={p.method === "cash" || p.method === "cash_out" ? "wallet" : p.method === "credit" ? "gift" : "qr"} size={17} />
              </div>
              <div className="grow">
                <div style={{ fontSize: 14, fontWeight: 550 }}>
                  {p.method}{p.orderId ? " · #" + p.orderId.slice(-4) : ""}{p.gatewayRef ? " · " + p.gatewayRef : ""}
                </div>
                <div className="muted" style={{ fontSize: 12 }}>{p.note || ""} <TimeAgo at={p.at} /></div>
              </div>
              <span className="mono" style={{ fontWeight: 650, color: N(p.amount) < 0 ? "var(--red)" : "var(--ink)" }}>
                {N(p.amount) < 0 ? "−" : ""}{fmt(Math.abs(N(p.amount)))}
              </span>
            </div>
          ))}
          {!r.payments.length && <div className="list-item muted">No transactions in this period</div>}
        </div>

        {/* Complaints + audit + email */}
        <div className="card pad mt16">
          <div className="kv"><span className="k">Complaints in period</span><span className="mono">{r.complaints.length}</span></div>
        </div>
        <div className="row gap8 mt12">
          <EmailReportButton />
          {staff.role >= 3 && (
            <Link className="btn xs sec" href="/s/audit"><Svg name="shield" size={14} /> Audit log</Link>
          )}
        </div>
        <div style={{ height: 12 }} />
        {r.compensations.length > 0 && (
          <div className="muted" style={{ fontSize: 12, padding: "0 4px" }}>
            Compensation detail: {r.compensations.map((c) => `${c.kind} ${fmt(N(c.amount))} (${c.method}) by ${byId(c.by)}`).join(" · ")}
          </div>
        )}
      </div>
    </div>
  );
}

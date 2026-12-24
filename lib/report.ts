/* Report period + aggregation shared by Reports screen, XLSX exports and the
   daily email — formulas ported from the prototype's staffReports(). */
import { db } from "./db";

export type Period = { kind: "day" | "week" | "month" | "year" | "all"; from: Date | null; to: Date | null; label: string };

/* This whole file used to build "today"/date boundaries from bare
   `new Date()` / `new Date(dateStr + "T00:00:00")` — both resolve in the
   SERVER's local time, which is UTC on Render/Vercel, not IST. A day-close
   run (or a manager opening Reports with no date picked) near midnight IST
   would silently query the wrong 24h window — one that doesn't line up with
   the IST-keyed Attendance/DayClose rows this same variance figure is meant
   to reconcile against. An explicit "+05:30" offset makes the parse
   unambiguous regardless of the server's own timezone. */
const istDateStr = () => new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
const istBoundary = (dateStr: string) => new Date(`${dateStr}T00:00:00+05:30`);

/** The current month as "YYYY-MM" in IST (the server clock is UTC, which is a month behind for the first 5½ hours of every month). */
export const istCurrentMonth = () => istDateStr().slice(0, 7);

/* Fraud-visibility flag for the Reports page's "Staff activity" table.
   Added 2026-10-22, owner request: "we don't need to be the only one
   noticing when one person's refund/cancel/comp numbers look off." Not a
   verdict — a busier counter naturally does more of all three — just a
   highlight so a real outlier doesn't require the owner to do the mental
   math themselves every time they open the page.

   Rule, deliberately simple and auditable rather than a statistical model
   nobody can explain to a confused staff member: flag anyone whose total
   actions (refunds + cancels + comps) are at least OUTLIER_MULTIPLIER times
   the team's average AND at least OUTLIER_MIN_ACTIONS in absolute terms —
   the floor exists so one action on a quiet day with a near-zero average
   doesn't light up as a false alarm. */
export const OUTLIER_MULTIPLIER = 2;
export const OUTLIER_MIN_ACTIONS = 3;

export type StaffActivityRow = { staffId: string; refunds: number; cancels: number; comps: number };

export function flagOutlierStaff<T extends StaffActivityRow>(rows: T[]): Set<string> {
  const totals = rows.map((r) => r.refunds + r.cancels + r.comps);
  if (!totals.length) return new Set();
  const avg = totals.reduce((s, n) => s + n, 0) / totals.length;
  const flagged = new Set<string>();
  rows.forEach((r, i) => {
    if (totals[i] >= OUTLIER_MIN_ACTIONS && totals[i] >= avg * OUTLIER_MULTIPLIER) flagged.add(r.staffId);
  });
  return flagged;
}

/** [from, to) of a calendar month in IST for a "YYYY-MM" string, or null if malformed. */
export function istMonthRange(m: unknown): { from: Date; to: Date } | null {
  if (typeof m !== "string") return null;
  const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(m);
  if (!match) return null;
  const y = Number(match[1]), mo = Number(match[2]);
  const ny = mo === 12 ? y + 1 : y, nm = mo === 12 ? 1 : mo + 1;
  return {
    from: istBoundary(`${y}-${String(mo).padStart(2, "0")}-01`),
    to: istBoundary(`${ny}-${String(nm).padStart(2, "0")}-01`),
  };
}

export function parsePeriod(sp: { p?: string; d?: string; m?: string; y?: string }): Period {
  const kind = (sp.p as Period["kind"]) || "day";
  if (kind === "day") {
    const d = istBoundary(sp.d || istDateStr());
    return { kind, from: d, to: new Date(d.getTime() + 86_400_000), label: d.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kolkata" }) };
  }
  if (kind === "week") {
    // the week (Mon–Sun) containing the given date (?d=), defaulting to today
    const ref = istBoundary(sp.d || istDateStr());
    const dow = (ref.getUTCDay() + 6) % 7; // 0 = Monday — getUTCDay is correct here since `ref` is already IST midnight expressed as a UTC instant
    const from = new Date(ref.getTime() - dow * 86_400_000);
    const to = new Date(from.getTime() + 7 * 86_400_000);
    const f = (x: Date) => x.toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "Asia/Kolkata" });
    return { kind, from, to, label: `Week ${f(from)} – ${f(new Date(to.getTime() - 86_400_000))}` };
  }
  if (kind === "month") {
    const [y, m] = (sp.m || istDateStr().slice(0, 7)).split("-").map(Number);
    const from = istBoundary(`${y}-${String(m).padStart(2, "0")}-01`);
    const nextY = m === 12 ? y + 1 : y, nextM = m === 12 ? 1 : m + 1;
    const to = istBoundary(`${nextY}-${String(nextM).padStart(2, "0")}-01`);
    return { kind, from, to, label: from.toLocaleDateString("en-IN", { month: "long", year: "numeric", timeZone: "Asia/Kolkata" }) };
  }
  if (kind === "year") {
    const y = Number(sp.y || istDateStr().slice(0, 4));
    return { kind, from: istBoundary(`${y}-01-01`), to: istBoundary(`${y + 1}-01-01`), label: String(y) };
  }
  return { kind: "all", from: null, to: null, label: "All time" };
}

const inRange = (p: Period) => (p.from ? { gte: p.from, lt: p.to! } : undefined);

/**
 * `collegeId` scopes every figure to one campus — pass a campus-scoped
 * staff member's own `collegeId` here. Omit it (undefined) for the
 * company-wide view: the Owner-facing daily/weekly email and cron reports
 * are meant to see every campus, so they call this with no second argument.
 * Before this parameter existed, EVERY caller got the unfiltered company
 * total regardless of who was asking — a Manager confined to one campus
 * saw every campus's cash/UPI/GST/expenses on the Reports screen and in
 * the XLSX export, not just their own.
 */
export async function computeReport(p: Period, collegeId?: string | null) {
  const at = inRange(p);
  const withCollege = (where: Record<string, unknown>) => (collegeId ? { ...where, collegeId } : where);
  const [payments, invoices, creditNotes, expenses, orders, compensations, complaints, cfg] = await Promise.all([
    db.payment.findMany({ where: withCollege(at ? { at } : {}), orderBy: { at: "desc" } }),
    db.invoice.findMany({ where: withCollege(at ? { at } : {}), orderBy: { at: "desc" } }),
    db.creditNote.findMany({ where: withCollege(at ? { at } : {}), orderBy: { at: "desc" } }),
    db.expense.findMany({ where: withCollege(at ? { at } : {}), orderBy: { at: "desc" } }),
    /* `status: { notIn: ["draft", "cancelled"] }` — an abandoned app booking
       never accepted at the counter, or an order cancelled before any wash
       happened, is not an order the counter "received". Without this, both
       inflated `ordersIn` (the Reports screen's "Orders received" tile),
       exactly the kind of drift the money-side figures above (payments,
       invoices) already avoid by construction — a cancelled order's payment
       is reversed via a refund row, never silently left in the total.
       Found in the admin/reports/registration audit, 2026-10-21. */
    /* `status: { notIn: ["draft", "cancelled"] }` — an abandoned app booking
       never accepted at the counter, or an order cancelled before any wash
       happened, is not an order the counter "received". Without this, both
       inflated `ordersIn` (the Reports screen's "Orders received" tile),
       exactly the kind of drift the money-side figures above (payments,
       invoices) already avoid by construction — a cancelled order's payment
       is reversed via a refund row, never silently left in the total.
       Found in the admin/reports/registration audit, 2026-10-21. */
    db.order.findMany({ where: withCollege({ ...(at ? { createdAt: at } : {}), status: { notIn: ["draft", "cancelled"] } }), include: { timeline: true } }),
    // Compensation/Complaint don't carry collegeId directly — scope through
    // the student they belong to, so a campus manager still only sees theirs.
    db.compensation.findMany({ where: { ...(at ? { at } : {}), ...(collegeId ? { student: { collegeId } } : {}) } }),
    db.complaint.findMany({ where: withCollege(at ? { at } : {}) }),
    db.appConfig.findUniqueOrThrow({ where: { id: "main" } }),
  ]);

  const N = (x: unknown) => Number(x || 0);
  const recv = (m: string) => payments.filter((x) => x.method === m && N(x.amount) > 0).reduce((s, x) => s + N(x.amount), 0);
  const cash = recv("cash"), upi = recv("upi"), credit = recv("credit");
  const refunds = -payments.filter((x) => x.method === "refund").reduce((s, x) => s + N(x.amount), 0);
  const cashOut = -payments.filter((x) => x.method === "cash_out").reduce((s, x) => s + N(x.amount), 0);
  const cashRefunds = -payments.filter((x) => x.method === "refund" && x.refundVia === "cash").reduce((s, x) => s + N(x.amount), 0);
  const total = cash + upi + credit;

  const expTotal = expenses.reduce((s, x) => s + N(x.amount), 0);
  const cashExpenses = expenses.filter((x) => x.method === "cash").reduce((s, x) => s + N(x.amount), 0);
  const settings = cfg.settings as { openingFloat?: number };
  const openingFloat = N(settings.openingFloat);
  // drawer math (day view): opening float + cash in − cash refunds − cash payouts − cash expenses
  const expectedDrawer = openingFloat + cash - cashRefunds - cashOut - cashExpenses;

  // Tax & GST — account (UPI) payments only carry invoices
  const taxable = invoices.reduce((s, x) => s + N(x.subtotal), 0);
  const gstCollected = invoices.reduce((s, x) => s + N(x.gst), 0);
  const cnGst = creditNotes.reduce((s, x) => s + N(x.gst), 0);
  const netGst = gstCollected - cnGst;
  /* NOT simply cash + credit: credit is never invoiced, but cash CAN be —
     "GST bill for cash" is a deliberate staff override (recordPay's
     staffInvoice flag), so a cash order can carry a real Invoice row just
     like a UPI one. Lumping ALL cash into "outside GST" would double-count
     that portion — it already sits inside taxable/gstCollected above via
     the invoices query — and the Reports page shows this figure captioned
     literally "are outside GST", a claim that must match what was actually
     invoiced (found live 2026-09-17: money-rules-sacred applies to what the
     report SAYS, not only to what it moves). */
  const cashInvoiced = invoices.filter((x) => x.method === "cash").reduce((s, x) => s + N(x.total), 0);
  const nonGstBucket = Math.max(0, cash - cashInvoiced) + credit;

  // operations
  const done = orders.filter((o) => o.status === "collected");
  const turnarounds = done
    .map((o) => {
      const r = o.timeline.find((t) => t.status === "received")?.at.getTime();
      const c = o.timeline.find((t) => t.status === "collected")?.at.getTime();
      return r && c ? (c - r) / 3_600_000 : null;
    })
    .filter((x): x is number => x != null);
  const avgTurnaround = turnarounds.length ? turnarounds.reduce((a, b) => a + b, 0) / turnarounds.length : 0;
  const rated = orders.filter((o) => o.rating);
  const avgRating = rated.length ? rated.reduce((s, o) => s + (o.rating || 0), 0) / rated.length : 0;

  const compCredit = compensations.filter((c) => c.method === "credit").reduce((s, c) => s + N(c.amount), 0);
  const compCash = compensations.filter((c) => c.method === "cash").reduce((s, c) => s + N(c.amount), 0);

  /* Cash fraud-tightening, 2026-11: `cash`/`expectedDrawer` above already
     told a manager THAT the drawer doesn't match, but never WHO handled
     which rupee of it — every cash Payment row looked the same regardless
     of which staff member recorded it. Payment.recordedBy (added
     alongside this) now carries that; group it here so a drawer mismatch
     narrows to a shift/person instead of staying a mystery for the whole
     day. Unattributed rows (recordedBy null — a student's own online
     payment, or anything predating this column) are grouped separately
     rather than silently dropped. */
  const cashByStaffId = new Map<string, number>();
  for (const p of payments) {
    if (p.method !== "cash" || N(p.amount) <= 0) continue;
    const key = p.recordedBy || "—";
    cashByStaffId.set(key, (cashByStaffId.get(key) || 0) + N(p.amount));
  }
  const staffIds = [...cashByStaffId.keys()].filter((k) => k !== "—");
  const staffRows = staffIds.length ? await db.staff.findMany({ where: { id: { in: staffIds } }, select: { id: true, name: true } }) : [];
  const staffName = new Map(staffRows.map((s) => [s.id, s.name]));
  const cashByStaff = [...cashByStaffId.entries()]
    .map(([id, amount]) => ({ id, name: id === "—" ? "Unattributed" : staffName.get(id) || "Former staff", amount }))
    .sort((a, b) => b.amount - a.amount);

  return {
    payments, invoices, creditNotes, expenses, orders, compensations, complaints,
    cash, upi, credit, total, refunds, cashOut,
    openingFloat, cashRefunds, cashExpenses, expectedDrawer,
    taxable, gstCollected, cnGst, netGst, nonGstBucket,
    ordersIn: orders.length, ordersDone: done.length, avgTurnaround, avgRating,
    compCredit, compCash, compCount: compensations.length,
    expTotal, net: total - refunds - cashOut - expTotal,
    cashByStaff,
  };
}

export async function reportText(p: Period) {
  const r = await computeReport(p);
  const f = (n: number) => "Rs " + n.toLocaleString("en-IN");
  return [
    `FabricFold report — ${p.label}`,
    ``,
    `COLLECTIONS`,
    `Cash: ${f(r.cash)}  UPI: ${f(r.upi)}  Credits: ${f(r.credit)}`,
    `Total received: ${f(r.total)}  Refunds: ${f(r.refunds)}  Cash payouts: ${f(r.cashOut)}`,
    ``,
    `TAX & GST (account payments only)`,
    `Taxable: ${f(r.taxable)}  GST collected: ${f(r.gstCollected)}  CN GST: ${f(r.cnGst)}  Net GST payable: ${f(r.netGst)}`,
    ``,
    `OPERATIONS`,
    `Orders in: ${r.ordersIn}  Completed: ${r.ordersDone}  Avg turnaround: ${r.avgTurnaround.toFixed(1)}h  Avg rating: ${r.avgRating.toFixed(1)}`,
    ``,
    `EXPENSES ${f(r.expTotal)} · NET ${f(r.net)}`,
    `Complaints: ${r.complaints.length}`,
  ].join("\n");
}

/** Point-in-time snapshot — not period-scoped, always "right now": the current
    order backlog and open complaints, regardless of when they were created. */
export async function currentBacklog(collegeId?: string | null) {
  const scope = collegeId ? { collegeId } : {};
  const [inProgress, ready, openComplaints] = await Promise.all([
    db.order.count({ where: { ...scope, status: { in: ["received", "processing"] } } }),
    db.order.count({ where: { ...scope, status: "ready" } }),
    db.complaint.count({ where: { ...scope, status: "open" } }),
  ]);
  return { inProgress, ready, pending: inProgress + ready, openComplaints };
}

export type ServiceMismatch = {
  orderId: string;
  studentId: string;
  studentName: string;
  collegeName: string;
  service: string;
  plan: string;
  at: number;
};

/** Owner safety net (2026-12, after staff kept giving free Wash & Iron to
    Bronze/Wash-only students): an order that burned a plan cycle
    (`usedCycle`) for a service the student's CURRENT plan buckets don't
    include. This can't perfectly reconstruct history — `Subscription.buckets`
    is the live snapshot, not a per-order record of what was active at the
    time (no such record exists on Order) — so a student who upgraded since
    could show a stale false positive. Good enough as an operational "check
    these" list, not an audit trail; kept to the last 30 days for that reason. */
export async function serviceMismatches(collegeId?: string | null): Promise<ServiceMismatch[]> {
  const scope = collegeId ? { collegeId } : {};
  const since = new Date(Date.now() - 30 * 86_400_000);
  const orders = await db.order.findMany({
    where: { ...scope, usedCycle: true, createdAt: { gte: since } },
    select: {
      id: true, service: true, createdAt: true,
      student: { select: { id: true, name: true, college: { select: { name: true } }, subscription: { select: { buckets: true, plan: true } } } },
    },
    orderBy: { createdAt: "desc" },
  });
  return orders
    .filter((o) => {
      const buckets = (o.student.subscription?.buckets as unknown as { service: string }[] | null) ?? [];
      return !buckets.some((b) => b.service === o.service);
    })
    .map((o) => ({
      orderId: o.id,
      studentId: o.student.id,
      studentName: o.student.name,
      collegeName: o.student.college?.name ?? "—",
      service: o.service,
      plan: o.student.subscription?.plan ?? "—",
      at: o.createdAt.getTime(),
    }));
}

/** The actual daily owner email: today + this week + this month + the current
    backlog snapshot, all in one message — so the owner sees today's activity
    and the wider trend without opening the app. */
export async function dailyEmailReport() {
  const [backlog, today, week, month] = await Promise.all([
    currentBacklog(),
    computeReport(parsePeriod({ p: "day" })),
    computeReport(parsePeriod({ p: "week" })),
    computeReport(parsePeriod({ p: "month" })),
  ]);
  const f = (n: number) => "Rs " + n.toLocaleString("en-IN");
  const todayLabel = new Date().toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kolkata" });

  const section = (label: string, r: Awaited<ReturnType<typeof computeReport>>) => [
    label,
    `Orders received: ${r.ordersIn}  Completed: ${r.ordersDone}  Collected: ${f(r.total)}  Complaints: ${r.complaints.length}`,
  ].join("\n");

  /* BVRIT and St Mary's are separate businesses: after the combined view, one
     block per college so neither's numbers are buried in the total. */
  const colleges = await db.college.findMany({ where: { active: true }, select: { id: true, name: true }, orderBy: { name: "asc" } });
  const perCollege: string[] = [];
  for (const c of colleges) {
    const [b, t, m] = await Promise.all([
      currentBacklog(c.id),
      computeReport(parsePeriod({ p: "day" }), c.id),
      computeReport(parsePeriod({ p: "month" }), c.id),
    ]);
    perCollege.push(
      ``,
      `━━ ${c.name.toUpperCase()} ━━`,
      `Right now — In progress: ${b.inProgress}  Ready to collect: ${b.ready}  Open complaints: ${b.openComplaints}`,
      section("Today", t),
      `Cash: ${f(t.cash)}  UPI: ${f(t.upi)}  Credits: ${f(t.credit)}  Expected in drawer: ${f(t.expectedDrawer)}`,
      section("This month", m),
      `Net (month): ${f(m.net)}  Expenses: ${f(m.expTotal)}`,
    );
  }

  return [
    `FabricFold — Daily Report — ${todayLabel}`,
    ``,
    `RIGHT NOW`,
    `In progress: ${backlog.inProgress}  Ready to collect: ${backlog.ready}  Pending total: ${backlog.pending}  Open complaints: ${backlog.openComplaints}`,
    ``,
    section("TODAY", today),
    ``,
    section("THIS WEEK", week),
    ``,
    section("THIS MONTH", month),
    ``,
    `Cash: ${f(today.cash)}  UPI: ${f(today.upi)}  Credits: ${f(today.credit)}  (today)`,
    `GST collected (today): ${f(today.gstCollected)}  Net GST payable (month): ${f(month.netGst)}`,
    ...perCollege,
  ].join("\n");
}

/* One-line WhatsApp summary of today's collections, per campus. Built from the
   same computeReport() figures as the email, so the two can never disagree. */
export async function dailyWhatsAppSummary() {
  const f = (n: number) => "₹" + Math.round(n).toLocaleString("en-IN");
  const colleges = await db.college.findMany({ where: { active: true }, select: { id: true, name: true }, orderBy: { name: "asc" } });
  const reports = await Promise.all(colleges.map((c) => computeReport(parsePeriod({ p: "day" }), c.id)));
  const parts = colleges.map((c, i) => {
    const t = reports[i];
    return `${c.name} collected ${f(t.total)} (cash ${f(t.cash)}, UPI ${f(t.upi)})`;
  });
  const date = new Date().toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "Asia/Kolkata" });
  return `Daily collections ${date}: ${parts.join(" | ")}`;
}

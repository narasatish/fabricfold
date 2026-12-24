"use client";
import { TimeAgo } from "@/components/time-ago";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { Svg } from "@/components/icons";
import { Qr } from "@/components/qr";
import { fmt, dateStr, initials, STATUS_LABEL, loyaltyBadge, tierBadge, upiLink } from "@/lib/format";
import { Seg, Sheet, Switch, useToast } from "@/components/chrome";
import { submitCompensation } from "@/lib/actions/credits";
import { assignSubscription, upgradeSubscription, cancelSubscription, adjustCycleUsage } from "@/lib/actions/subscription";
import { issueBag, releaseBagCode, setBagCode, reissueBagSameCode } from "@/lib/actions/bags";
import { walkInOrder, advanceStatus } from "@/lib/actions/orders";
import { sellCyclePack } from "@/lib/actions/subscription";
import { CYCLE_RATES, CYCLE_KG_LIMIT, collegeUsesCycleBasedPricing, collegeExpressFee, expressItemRate } from "@/lib/money";
import { enqueueIntake, newIdemKey } from "@/lib/offline-queue";
import { topUpCredits } from "@/lib/actions/ops";
import { updateStudentPhone, updateStudentDetails, resetStudentPassword } from "@/lib/actions/admin";
import { eraseStudentData } from "@/lib/actions/privacy";

type Student = {
  id: string;
  name: string;
  kind: string;
  phone: string;
  credits: number;
  lifetimePieces: number;
  createdAt: number;
  college: { id: string; name: string } | null;
  subscription: {
    active: boolean; plan: string; cyclesTotal: number; cyclesUsed: number; kgPerCycle: number;
    expiresAt: number | null; cancelledAt: number | null; cancelledReason: string | null;
    cycleLog: { at: number; orderId: string }[];
    buckets: { service: string; label: string; cycles: number; used: number; kgPerCycle: number }[];
  } | null;
  bags: { id: string; code: string; tier: string | null; complimentary: boolean; price: number; status: string; issuedAt: number }[];
  orders: { id: string; status: string; service: string; total: number; createdAt: number }[];
  compensations: { id: string; kind: string; amount: number; method: string; comment: string | null; at: number }[];
  creditUses: { id: string; amount: number; orderId: string; at: number }[];
};

const KIND_LABEL: Record<string, string> = { damage: "Damage", stain: "Stain / re-do", missing: "Missing item", goodwill: "Goodwill", manual: "Adjustment" };

type CollegePlan = { id: string; name: string; tier: string | null; price: number; gross: number; gstApplies: boolean; buckets: { service: string; label: string; cycles: number; kgPerCycle: number }[] };

type Rates = Record<string, { label: string; items: [string, number][] }>;

export default function StaffCustomerClient({ student, displayId, staffRole, plans, rates, collegeHasRatesOverride, collegeExpressOverride, gstEnabled, colleges, expressEnabled, paymentUpiId, paymentPayeeName }: { student: Student; displayId: string; staffRole: number; plans: CollegePlan[]; rates: Rates; collegeHasRatesOverride: boolean; collegeExpressOverride: Record<string, number> | null; gstEnabled: boolean; colleges: { id: string; name: string; closedWeekday: number | null }[]; expressEnabled: boolean; paymentUpiId: string; paymentPayeeName: string }) {
  const router = useRouter();
  const toast = useToast();
  const tier = loyaltyBadge(student.lifetimePieces);
  const [showPhoneEdit, setShowPhoneEdit] = useState(false);
  const [pwResetBusy, setPwResetBusy] = useState(false);
  const [showDetails, setShowDetails] = useState(false);
  const [details, setDetails] = useState({
    name: student.name,
    collegeId: student.college?.id ?? "",
  });
  const [detailsBusy, setDetailsBusy] = useState(false);

  const doSaveDetails = async () => {
    setDetailsBusy(true);
    try {
      const r = await updateStudentDetails(student.id, {
        name: details.name,
        // Only Admin+ may move a student to another campus; a Manager's save is name-only.
        collegeId: staffRole >= 3 ? (details.collegeId || undefined) : undefined,
      });
      if (!r.ok) return toast(r.error || "Failed", true);
      toast(r.changed ? "Details updated" : "Nothing changed");
      setShowDetails(false);
      router.refresh();
    } catch (e) {
      toast(e instanceof Error ? e.message : "Failed", true);
    } finally {
      setDetailsBusy(false);
    }
  };
  const [newPhone, setNewPhone] = useState(student.phone);
  const [phoneLoading, setPhoneLoading] = useState(false);
  const [showComp, setShowComp] = useState(false);
  const [comp, setComp] = useState({ kind: "damage", amount: 0, comment: "" });
  const [showAssign, setShowAssign] = useState(false);
  const [assignPlanId, setAssignPlanId] = useState(plans[0]?.id || "");
  const [assignMethod, setAssignMethod] = useState<"cash" | "upi">("upi");
  const [assignLoading, setAssignLoading] = useState(false);
  const assignPlan = plans.find((p) => p.id === assignPlanId) || plans[0];

  // Walk-in order (student at the counter without a booking)
  const serviceKeys = Object.keys(rates);
  // Owner, 2026-11: scanning a subscriber's QR should jump straight to
  // THEIR plan's own service(s) — a Bronze/Gold (one bucket) student never
  // needs to see Dry Clean or the other service in the dropdown, a Silver
  // (two buckets) student sees just those two — not the full 4-service menu
  // every walk-in gets. "Other services" (below) is the deliberate escape
  // hatch for a genuine per-piece add-on alongside the plan.
  const planBucketServices = (student.subscription?.buckets ?? [])
    .map((b) => b.service)
    .filter((svc) => serviceKeys.includes(svc));
  const subHasCycles = !!student.subscription?.active;
  const hasRestrictedPlanServices = subHasCycles && planBucketServices.length > 0;
  // Wash & Fold is the default service everywhere else — Dry Clean happening
  // to be first in the college's rates object made IT the default instead,
  // which is wrong for the overwhelming majority of walk-ins (owner, Sep 22).
  const defaultWiService = hasRestrictedPlanServices
    ? planBucketServices[0]
    : serviceKeys.includes("washFold") ? "washFold" : serviceKeys[0] || "washIron";
  const [showWalkIn, setShowWalkIn] = useState(false);
  const [showAllServices, setShowAllServices] = useState(!hasRestrictedPlanServices);
  const [wiService, setWiService] = useState(defaultWiService);
  const [wiQty, setWiQty] = useState<Record<string, number>>({});
  const [wiCycles, setWiCycles] = useState(1);
  const [packSvc, setPackSvc] = useState<"washFold" | "washIron">("washFold");
  const visibleServiceKeys = showAllServices || !hasRestrictedPlanServices ? serviceKeys : planBucketServices;
  const [packCycles, setPackCycles] = useState(16);
  const [packMethod, setPackMethod] = useState<"cash" | "upi">("cash");
  const [packApplyCredits, setPackApplyCredits] = useState(false);
  const [assignApplyCredits, setAssignApplyCredits] = useState(false);
  const [packBusy, setPackBusy] = useState(false);
  const [wiWeight, setWiWeight] = useState(0);
  // On a plan, burning a cycle is the normal case at the counter — buying a
  // new cycle mid-order isn't offered at all right now (owner, Sep 22: "no
  // scope for students paying for cycles for now... when they are exhausted
  // they can buy the cycles later on"), so defaulting this ON matches how
  // every walk-in for a subscribed student is actually meant to be billed.
  const [wiUseCycle, setWiUseCycle] = useState(subHasCycles);
  const [wiNoGst, setWiNoGst] = useState(false);
  const [wiExpress, setWiExpress] = useState(false);
  const [wiLoading, setWiLoading] = useState(false);
  const wiItems = rates[wiService]?.items || [];
  // College-aware: a college with its own rates override (e.g. BVRIT) never
  // sells washFold/washIron by the cycle — always itemized, like the
  // customer order screen. Mirrors OrderNewClient.tsx's cycleBased logic.
  const wiCycleBased = collegeUsesCycleBasedPricing(wiService, collegeHasRatesOverride);
  // Per-piece colleges (BVRIT) price express INTO each item's rate (50% more
  // per garment) instead of a flat fee — see lib/money.ts's expressItemRate.
  const wiExpressPerPiece = wiExpress && !wiCycleBased;
  const wiSubtotal = wiItems.reduce((s, [label, price]) => s + (wiExpressPerPiece ? expressItemRate(price) : price) * (wiQty[label] || 0), 0);
  const wiPieces = wiItems.reduce((s, [label]) => s + (wiQty[label] || 0), 0);
  /* Bug fixed here: this quoted 40% of subtotal — the OLD express model,
     removed everywhere else in Sep 2026 in favor of a flat same-day fee. The
     staff-facing preview never got updated, so it was quoting a wrong number
     (and now, with per-college flat fees like BVRIT's ₹80/₹120, a very
     wrong one) even though the actual charge submitted to the server was
     always correct. Same function that bills it, per this codebase's own
     rule for these previews. Cycle colleges keep the flat fee; per-piece
     colleges already priced the premium into wiSubtotal above. */
  const wiExpressSurcharge = wiExpress && !wiUseCycle && wiCycleBased ? collegeExpressFee(wiService, collegeExpressOverride) : 0;
  const wiGst = wiUseCycle || wiNoGst || !gstEnabled ? 0 : Math.round((wiSubtotal + wiExpressSurcharge) * 0.18);

  // Bags — first is complimentary, replacements are sold at the counter
  const activeBag = student.bags.find((b) => b.status === "active") || null;
  // Mirrors issueBag: the free bag is a subscription perk, and a plan change
  // swaps the label free. A walk-in with no plan pays for theirs.
  const bagsNewestFirst = [...student.bags].sort((a, b) => b.issuedAt - a.issuedAt);
  const subscribedNow = !!student.subscription?.active;
  const hadFreeBag = student.bags.some((b) => b.complimentary);
  // Tier of the plan they're on NOW vs the tier stamped on their newest bag.
  const currentTier = subscribedNow
    ? (plans.find((p) => p.name === student.subscription!.plan)?.tier ?? null)
    : null;
  const lastBagTier = bagsNewestFirst[0]?.tier ?? null;
  const planTierChanged = bagsNewestFirst.length > 0 && lastBagTier !== currentTier;
  const bagIsFree = (subscribedNow && !hadFreeBag) || planTierChanged;
  const tierPill = tierBadge(currentTier as "bronze" | "silver" | "gold" | null);
  const [showBag, setShowBag] = useState(false);
  const [bagPrice, setBagPrice] = useState(0);
  const [bagMethod, setBagMethod] = useState<"cash" | "upi">("cash");
  const [bagBusy, setBagBusy] = useState(false);

  const doIssueBag = async () => {
    setBagBusy(true);
    try {
      const r = await issueBag(student.id, { price: bagIsFree ? 0 : bagPrice, method: bagMethod });
      if (!r.ok) return toast(r.error || "Failed", true);
      toast(`Bag ${r.code} issued${r.complimentary ? " — complimentary" : ` · ₹${r.price}`}`);
      setShowBag(false);
      setBagPrice(0);
      router.refresh();
    } catch (e) {
      toast(e instanceof Error ? e.message : "Failed", true);
    } finally {
      setBagBusy(false);
    }
  };

  /* A lost bag does not change who the student is. They get a fresh bag with
     the SAME number printed on it, because a customer ID that changes whenever
     someone mislays a bag is not an identity. */
  const [reissueBusy, setReissueBusy] = useState(false);
  const doReissue = async (bagId: string, code: string) => {
    if (!confirm(
      `Reissue ${code} to ${student.name}?

` +
      `They keep the same customer ID — a new bag is printed with ${code} on it, free.

` +
      `If the old bag turns up later it will also say ${code}. Destroy it; do not put it back into stock.`,
    )) return;
    setReissueBusy(true);
    try {
      const r = await reissueBagSameCode(bagId, "lost");
      if (!r.ok) return toast(r.error || "Failed", true);
      toast(`${r.code} reissued — same ID, new bag`);
      router.refresh();
    } catch (e) {
      toast(e instanceof Error ? e.message : "Failed", true);
    } finally {
      setReissueBusy(false);
    }
  };

  /* Change the printed number a student carries.

     Needed when the counter has a specific bag in hand and the student must
     end up with the number on it. Everything downstream reads the code from
     the same row, so no other screen needs touching. */
  const [editBagBusy, setEditBagBusy] = useState(false);
  const doEditBagCode = async (bagId: string, current: string) => {
    const next = prompt(
      `Customer ID for ${student.name}

Currently ${current}. Type the code printed on the bag they are being given.
` +
      `The letter must match their plan, and the code must not already be held by another student.`,
      current,
    );
    if (!next || next.trim().toUpperCase() === current) return;
    if (editBagBusy) return;
    setEditBagBusy(true);
    try {
      const r = await setBagCode(bagId, next);
      if (!r.ok) return toast(r.error || "Failed", true);
      toast(r.changed ? `Customer ID is now ${r.code}` : "Unchanged");
      router.refresh();
    } catch (e) {
      toast(e instanceof Error ? e.message : "Failed", true);
    } finally {
      setEditBagBusy(false);
    }
  };

  /* Release the customer ID back to the pool — the student has left the campus.
     Kept apart from "lost" and "replaced" because only this frees the code for
     somebody else, and the confirm spells out what that means. The action
     itself refuses while a plan or an open order is live. */
  const [releaseBusy, setReleaseBusy] = useState(false);
  const doReleaseBag = async (bagId: string, code: string) => {
    if (!confirm(
      `Release customer ID ${code}?\n\n` +
      `Use this when the student has left the campus. ${code} goes back into the pool and will be issued to a new student. ` +
      `Their past orders keep this code — only future issuing is affected.\n\n` +
      `For a bag that was lost or swapped on a plan change, use Lost or Replaced instead: those keep the code reserved.`,
    )) return;
    setReleaseBusy(true);
    try {
      const r = await releaseBagCode(bagId);
      if (!r.ok) return toast(r.error || "Failed", true);
      toast(`${r.code} released — free for a new student`);
      router.refresh();
    } catch (e) {
      toast(e instanceof Error ? e.message : "Failed", true);
    } finally {
      setReleaseBusy(false);
    }
  };

  // Change plan mid-term — pay only the difference, keep cycles already used
  const [showUpgrade, setShowUpgrade] = useState(false);
  const [upgradePlanId, setUpgradePlanId] = useState("");
  const [upgradeMethod, setUpgradeMethod] = useState<"cash" | "upi">("cash");
  const [upgradeBusy, setUpgradeBusy] = useState(false);
  const currentPlanName = student.subscription?.plan || "";
  const upgradeOptions = plans.filter((p) => p.name !== currentPlanName);
  const upgradePlan = upgradeOptions.find((p) => p.id === upgradePlanId) || null;

  const doUpgrade = async () => {
    if (!upgradePlan) return;
    setUpgradeBusy(true);
    try {
      const r = await upgradeSubscription(student.id, upgradePlan.id, upgradeMethod);
      if (!r.ok) return toast(r.error || "Failed", true);
      toast(`Moved to ${upgradePlan.name} — collected ${fmt(r.difference)}${r.tierChanged ? ". Issue a new bag for the new tier." : ""}`);
      setShowUpgrade(false);
      router.refresh();
    } catch (e) {
      toast(e instanceof Error ? e.message : "Failed", true);
    } finally {
      setUpgradeBusy(false);
    }
  };

  // Cancel a plan (Admin+). The reason is mandatory and shown to the student.
  const [showCancel, setShowCancel] = useState(false);
  const [cancelReason, setCancelReason] = useState("");
  const [cancelBusy, setCancelBusy] = useState(false);
  const cyclesLeft = student.subscription
    ? Math.max(0, student.subscription.cyclesTotal - student.subscription.cyclesUsed)
    : 0;

  // Correct cycle usage per bucket (Admin+) — e.g. fixing a bulk-import count.
  const [showCycleEdit, setShowCycleEdit] = useState(false);
  const [cycleEdits, setCycleEdits] = useState<Record<string, number>>({});
  const [cycleEditBusy, setCycleEditBusy] = useState(false);
  const openCycleEdit = () => {
    const init: Record<string, number> = {};
    (student.subscription?.buckets ?? []).forEach((b) => { init[b.service] = b.used; });
    setCycleEdits(init);
    setShowCycleEdit(true);
  };
  const doAdjustCycles = async () => {
    setCycleEditBusy(true);
    try {
      const updates = Object.entries(cycleEdits).map(([service, used]) => ({ service, used }));
      const r = await adjustCycleUsage(student.id, updates);
      if (!r.ok) return toast(r.error || "Failed", true);
      toast(r.changed ? "Cycle usage corrected" : "Nothing changed");
      setShowCycleEdit(false);
      router.refresh();
    } catch (e) {
      toast(e instanceof Error ? e.message : "Failed", true);
    } finally {
      setCycleEditBusy(false);
    }
  };

  // Forfeits any unused cycles — irreversible, same guard as reissue/release above.
  const doCancel = async () => {
    if (!confirm(`Cancel ${student.name}'s plan?\n\n${cyclesLeft > 0 ? `${cyclesLeft} unused cycle(s) will be forfeited. ` : ""}This cannot be undone from here — they'd need a fresh plan assigned.`)) return;
    setCancelBusy(true);
    try {
      const r = await cancelSubscription(student.id, cancelReason);
      if (!r.ok) return toast(r.error || "Failed", true);
      toast(`Plan cancelled${r.cyclesForfeited ? ` — ${r.cyclesForfeited} cycle(s) forfeited` : ""}`);
      setShowCancel(false);
      setCancelReason("");
      router.refresh();
    } catch (e) {
      toast(e instanceof Error ? e.message : "Failed", true);
    } finally {
      setCancelBusy(false);
    }
  };

  // Wallet top-up (money physically received first)
  const [showTopUp, setShowTopUp] = useState(false);
  const [tuAmount, setTuAmount] = useState(0);
  const [tuMethod, setTuMethod] = useState<"cash" | "upi">("upi");
  const [tuLoading, setTuLoading] = useState(false);
  const doTopUp = async () => {
    setTuLoading(true);
    try {
      const r = await topUpCredits(student.id, tuAmount, tuMethod);
      if (!r.ok) return toast(r.error || "Failed", true);
      toast(`₹${tuAmount} added to wallet`);
      setShowTopUp(false);
      setTuAmount(0);
      router.refresh();
    } catch (e) {
      toast(e instanceof Error ? e.message : "Failed", true);
    } finally {
      setTuLoading(false);
    }
  };

  const packCreditCover = Math.min(student.credits, packCycles * CYCLE_RATES[packSvc]);
  const doSellPack = async () => {
    const price = packCycles * CYCLE_RATES[packSvc];
    const cash = price - (packApplyCredits ? packCreditCover : 0);
    if (!confirm(`Sell ${packCycles} ${packSvc === "washFold" ? "Wash & Fold" : "Wash & Iron"} cycles for ₹${price}${packApplyCredits && packCreditCover > 0 ? ` (₹${packCreditCover} credit + ₹${cash} ${packMethod})` : ` (${packMethod})`}?`)) return;
    setPackBusy(true);
    try {
      const r = await sellCyclePack(student.id, { service: packSvc, cycles: packCycles, method: packMethod, applyCredits: packApplyCredits });
      if (!r.ok) return toast(r.error || "Failed", true);
      toast(`${r.cycles} cycles added — ₹${r.price} recorded`);
      router.refresh();
    } catch (e) {
      toast(e instanceof Error ? e.message : "Failed", true);
    } finally {
      setPackBusy(false);
    }
  };

  const doWalkIn = async () => {
    // Weight is what tells staff how many cycles a bag actually needs — a
    // cycle-based order placed with no weight recorded has nothing behind
    // the cycle count staff picked (owner, Sep 22: "adding weight is
    // mandatory for st marys students and faculty"). BVRIT is per-piece and
    // never hits this (wiCycleBased is false there).
    if (wiCycleBased && !wiWeight) {
      toast("Enter the weight (kg) before creating this order", true);
      return;
    }
    const intake = {
      studentId: student.id,
      studentLabel: student.name,
      service: wiService,
      cycles: wiCycleBased ? wiCycles : undefined,
      items: wiItems.map(([label]) => ({ label, qty: wiQty[label] || 0 })).filter((i) => i.qty > 0),
      weightKg: wiWeight || null,
      useCycle: wiUseCycle,
      noGst: wiNoGst,
      express: wiExpress,
    };

    /* No connection: save it and let the student go.
       Checked BEFORE calling, because a server action with no network hangs
       and then throws — the staff member would be left holding a bag with no
       idea whether it registered. */
    if (typeof navigator !== "undefined" && !navigator.onLine) {
      enqueueIntake(intake);
      setShowWalkIn(false);
      setWiQty({});
      toast("Saved on this device — it will send when the connection returns");
      return;
    }

    setWiLoading(true);
    /* The key travels with the request so a retry after a TIMEOUT cannot book
       the same bag in twice: the server may well have committed before the
       connection died. */
    const idemKey = newIdemKey();
    let r: Awaited<ReturnType<typeof walkInOrder>> | null = null;
    try {
      r = await walkInOrder(student.id, { ...intake, idemKey });
    } catch {
      /* Thrown, not returned — the network died mid-flight. Whether the server
         committed is unknowable from here, which is exactly what the key is
         for: queue it, and the replay resolves to the same single order. */
      enqueueIntake({ ...intake, idemKey });
      setWiLoading(false);
      setShowWalkIn(false);
      setWiQty({});
      toast("Connection lost — order saved on this device and will send itself", true);
      return;
    }
    setWiLoading(false);
    if (!r.ok) return toast(r.error || "Failed", true);
    // Counter-flow redesign (owner, 2026-11): a walk-in is counted and
    // priced at the counter already, so it goes straight to "processing" —
    // no separate "Start processing" click. Best-effort; a failure here just
    // leaves the order at "received" for the manual button to pick up.
    if (r.id) await advanceStatus(r.id).catch(() => {});
    toast(`Walk-in order #${r.id?.slice(-4)} created — processing started`);
    setShowWalkIn(false);
    setWiQty({});
    router.push(`/s/orders/${r.id}`);
  };

  const assignCreditCover = Math.min(student.credits, assignPlan?.gross || 0);
  const doAssign = async () => {
    if (!assignPlan) return;
    setAssignLoading(true);
    try {
      const r = await assignSubscription(student.id, assignPlan.id, assignMethod, assignApplyCredits);
      if (!r.ok) return toast(r.error || "Failed", true);
      if (r.bagError) {
        toast(`Plan activated, but bag issue failed: ${r.bagError} — issue manually`, true);
      } else {
        toast("Plan activated");
      }
      setShowAssign(false);
      router.refresh();
    } catch (e) {
      toast(e instanceof Error ? e.message : "Failed", true);
    } finally {
      setAssignLoading(false);
    }
  };

  const [compBusy, setCompBusy] = useState(false);
  const doComp = async () => {
    if (!confirm(`Issue ${fmt(comp.amount)} store credit to ${student.name}? This cannot be undone from here.`)) return;
    setCompBusy(true);
    try {
      const r = await submitCompensation({ studentId: student.id, orderId: null, kind: comp.kind, amount: comp.amount, comment: comp.comment });
      if (!r.ok) return toast(r.error || "Failed", true);
      toast("Compensation issued");
      setShowComp(false);
      router.refresh();
    } catch (e) {
      toast(e instanceof Error ? e.message : "Failed", true);
    } finally {
      setCompBusy(false);
    }
  };

  // Students have no self-service way to change their number — they come to
  // the counter and an Admin makes the change here.
  const doPhoneChange = async () => {
    setPhoneLoading(true);
    try {
      const r = await updateStudentPhone(student.id, newPhone);
      if (!r.ok) return toast(r.error || "Failed", true);
      toast("Phone number updated");
      setShowPhoneEdit(false);
      router.refresh();
    } catch (e) {
      toast(e instanceof Error ? e.message : "Failed", true);
    } finally {
      setPhoneLoading(false);
    }
  };

  /* Found 2026-09-11: eraseStudentData existed as a fully-tested server
     action (including a guard against erasing while an order is in-flight)
     but was never called from any button anywhere in the app — there was no
     way for staff to actually erase a student's account. */
  const [showErase, setShowErase] = useState(false);
  const [eraseReason, setEraseReason] = useState("");
  const [eraseBusy, setEraseBusy] = useState(false);
  const doErase = async () => {
    setEraseBusy(true);
    try {
      const r = await eraseStudentData(student.id, eraseReason);
      if (!r.ok) return toast(r.error || "Failed", true);
      toast("Account erased");
      setShowErase(false);
      router.push("/s/students");
    } catch (e) {
      toast(e instanceof Error ? e.message : "Failed", true);
    } finally {
      setEraseBusy(false);
    }
  };

  return (
    <div className="pad">
      {/* Profile card */}
      <div className="card pad">
        <div className="row gap12" style={{ marginBottom: "14px" }}>
          <div className="avatar" style={{ width: "56px", height: "56px", fontSize: "20px" }}>{initials(student.name)}</div>
          <div style={{ flex: 1 }}>
            <div className="h-md">{student.name}</div>
            <div className="muted mono">ID {displayId}</div>
            <div className="row gap8" style={{ alignItems: "center" }}>
              <div className="muted" style={{ fontSize: "12px" }}>+91 {student.phone}</div>
              {staffRole >= 2 && (
                <button
                  className="action"
                  style={{ padding: "2px 6px" }}
                  aria-label="Change phone number"
                  onClick={() => { setNewPhone(student.phone); setShowPhoneEdit(true); }}
                >
                  <Svg name="edit" size={13} />
                </button>
              )}
              {staffRole >= 2 && (
                <button
                  className="action"
                  style={{ padding: "2px 6px" }}
                  aria-label="Reset student's password"
                  disabled={pwResetBusy}
                  onClick={async () => {
                    if (!confirm(`Clear ${student.name}'s password? They'll set a new one with their phone and customer ID next time they sign in.`)) return;
                    setPwResetBusy(true);
                    try {
                      const r = await resetStudentPassword(student.id);
                      toast(r.ok ? "Password cleared" : r.error || "Failed", !r.ok);
                    } finally {
                      setPwResetBusy(false);
                    }
                  }}
                >
                  <Svg name="shield" size={13} />
                </button>
              )}
            </div>
          </div>
          {/* student-ID QR removed (owner, Sep 2026) — staff search by code/phone */}
        </div>
        <div className="row gap8">
          {tierPill && (
            <span
              className="pill"
              style={{ background: tierPill.bg, color: tierPill.fg, fontWeight: 700, border: `1.5px solid ${tierPill.fg}` }}
            >
              {tierPill.name} plan
            </span>
          )}
          <span className="pill" style={{ background: tier.bg, color: tier.fg }}>{tier.name}</span>
          <span className="pill gray">{student.lifetimePieces} pcs lifetime</span>
        </div>
        <div className="divider" />
        <div className="kv">
          <span className="k">College</span>
          <span>
            {student.college?.name || "—"}
            {staffRole >= 2 && (
              <button
                className="action"
                style={{ padding: "2px 6px", marginLeft: 6 }}
                aria-label="Edit name and campus"
                onClick={() => {
                  setDetails({ name: student.name, collegeId: student.college?.id ?? "" });
                  setShowDetails(true);
                }}
              >
                <Svg name="edit" size={13} />
              </button>
            )}
          </span>
        </div>
        <div className="kv"><span className="k">Store credit</span><span className="mono">{fmt(student.credits)}</span></div>
        <div className="kv"><span className="k">Member since</span><span>{dateStr(student.createdAt)}</span></div>
      </div>

      <button
        className="btn mt12"
        onClick={() => {
          // Recompute from the current subscription rather than trusting
          // these useStates' mount-time values: staff routinely assign a
          // plan then immediately open a walk-in order for the same visit,
          // which updates `student` via a server refresh without remounting
          // this component — leaving the old (pre-plan) defaults in place.
          setShowAllServices(!hasRestrictedPlanServices);
          setWiService(defaultWiService);
          setWiUseCycle(subHasCycles);
          setWiQty({});
          setShowWalkIn(true);
        }}
      >
        <Svg name="plus" size={17} /> New walk-in order
      </button>

      <div className="row gap8 mt10">
        <button className="btn ghost" onClick={() => setShowTopUp(true)}>
          <Svg name="wallet" size={17} /> Add money
        </button>
        <button className="btn ghost" onClick={() => setShowComp(true)}>
          <Svg name="gift" size={17} /> Compensation
        </button>
      </div>

      {staffRole >= 2 && !student.subscription?.active && plans.length > 0 && (
        <button className="btn mt10" onClick={() => setShowAssign(true)}>
          <Svg name="layers" size={17} /> Assign a plan
        </button>
      )}

      {/* Subscription */}
      {student.subscription && (
        <div className="card pad mt16">
          <div className="between">
            <div className="h-sm">Subscription</div>
            <span className={`pill ${student.subscription.active ? "" : student.subscription.cancelledAt ? "red" : "amber"}`}>
              {student.subscription.active ? "Active" : student.subscription.cancelledAt ? "Cancelled" : "Pending"}
            </span>
          </div>
          <div className="kv mt8"><span className="k">Plan</span><span>{student.subscription.plan}</span></div>
          <div className="kv"><span className="k">Cycles used</span><span className="mono">{student.subscription.cyclesUsed} / {student.subscription.cyclesTotal}</span></div>
          {student.subscription.buckets.map((b) => (
            <div key={b.service} className="kv" style={{ paddingLeft: 12 }}>
              <span className="k muted" style={{ fontSize: 12.5 }}>{b.label}</span>
              <span className="mono muted" style={{ fontSize: 12.5 }}>{b.used} / {b.cycles}</span>
            </div>
          ))}
          {/* The reason a plan was cancelled is recorded server-side precisely
              so it isn't lost — showing it here is the other half of that;
              without it staff have no way to see WHY short of a DB query. */}
          {!student.subscription.active && student.subscription.cancelledAt && (
            <div className="kv"><span className="k">Cancelled</span><span>{dateStr(student.subscription.cancelledAt)}{student.subscription.cancelledReason ? ` — ${student.subscription.cancelledReason}` : ""}</span></div>
          )}
          <div className="row wrap gap8 mt12">
            {staffRole >= 2 && student.subscription.active && upgradeOptions.length > 0 && (
              <button className="btn xs sec" onClick={() => { setUpgradePlanId(upgradeOptions[0].id); setShowUpgrade(true); }}>
                <Svg name="layers" size={13} /> Change plan
              </button>
            )}
            {staffRole >= 3 && student.subscription.active && (
              <button className="btn xs sec" onClick={openCycleEdit}>
                <Svg name="edit" size={13} /> Correct cycles used
              </button>
            )}
            {staffRole >= 3 && student.subscription.active && (
              <button className="btn xs sec" onClick={() => setShowCancel(true)}>
                <Svg name="x" size={13} /> Cancel plan
              </button>
            )}
          </div>
          <div className="kv"><span className="k">Per cycle</span><span>up to {CYCLE_KG_LIMIT} kg</span></div>
          {student.subscription.expiresAt && (
            <div className="kv"><span className="k">Expires</span><span>{dateStr(student.subscription.expiresAt)}</span></div>
          )}
          {student.subscription.cycleLog.length > 0 && (
            <>
              <div className="divider" />
              <div className="label" style={{ marginBottom: 6 }}>Cycle usage</div>
              {student.subscription.cycleLog.slice(0, 8).map((c, i) => (
                <div key={i} className="kv" style={{ padding: "4px 0" }}>
                  <span className="k" style={{ fontSize: 13 }}>{dateStr(c.at)}</span>
                  <span className="muted" style={{ fontSize: 12.5 }}>{c.orderId ? "#" + c.orderId.slice(-4) : "1 cycle"}</span>
                </div>
              ))}
            </>
          )}
        </div>
      )}

      {/* Flexible cycle PACKS — the owner's "6 months x 4 a month" model for
          faculty (any count — 1, 2, 10, 20…), and a top-up for any student
          whose plan cycles have run out but the term hasn't. Manager+ takes
          the money here.

          Deliberately NOT nested inside `orders.length > 0` (bug found
          2026-09-15 testing a freshly-registered faculty member): a brand
          new student has zero orders by definition, so nesting this inside
          that gate made it impossible to ever sell their FIRST cycle pack —
          they need cycles to place an order, but the only place to buy
          cycles only appeared after they'd already placed one. The Bag
          section just below had the exact same bug — staff could not even
          issue a brand-new student's bag without this split, since "Bag"
          was nested in the same gate. Only Order history genuinely needs
          `orders.length > 0` (nothing to list otherwise), so that's the
          only one still gated on it, standalone, below.

          Also hidden for BVRIT entirely (owner: "BVRIT is never sold
          cycles — no subscription plans, no cycle packs — for students or
          staff, full stop"). sellCyclePack's own server-side gate already
          refuses this for BVRIT (requireCyclesEnabled), so nothing unsafe
          could happen before this — but showing a form whose only possible
          outcome is a refusal is its own kind of confusing, and BVRIT is
          purely per-piece for now; cycle/subscription support for them is
          a future, separate decision, not something this screen should be
          offering today. */}
      {staffRole >= 2 && student.college?.name.trim().toUpperCase() !== "BVRIT" && (
        <>
          <div className="sec-title mt20">Cycle pack (top-up)</div>
          <div className="card pad mt10">
            <div className="row gap8" style={{ flexWrap: "wrap", alignItems: "center" }}>
              <select className="input" style={{ width: "auto" }} value={packSvc} onChange={(e) => setPackSvc(e.target.value as "washFold" | "washIron")}>
                <option value="washFold">Wash &amp; Fold · ₹{CYCLE_RATES.washFold}/cycle</option>
                <option value="washIron">Wash &amp; Iron · ₹{CYCLE_RATES.washIron}/cycle</option>
              </select>
              <div className="qty">
                {/* Any count — 1, 2, 10, 20, whatever a faculty member wants
                    to pay for at once (owner, Sep 2026: "faculty can buy any
                    number of cycles even 1, 2, 10, 20 at once"). Was stepped
                    by 4 only (the owner's OWN "6 months × 4/month" habit,
                    from the comment above), which meant the +/− buttons
                    literally could not reach 1, 2, or 10 from the default of
                    16 — the direct number field is the actual fix; +/− now
                    step by 1 so they still work for quick nudges. */}
                <button onClick={() => setPackCycles((c) => Math.max(1, c - 1))}>−</button>
                <input
                  type="number"
                  className="mono"
                  style={{ width: "56px", textAlign: "center", border: "none", background: "transparent" }}
                  min={1}
                  max={200}
                  value={packCycles}
                  onChange={(e) => {
                    const n = Math.floor(Number(e.target.value));
                    setPackCycles(Number.isFinite(n) ? Math.min(200, Math.max(1, n)) : 1);
                  }}
                />
                <button onClick={() => setPackCycles((c) => Math.min(200, c + 1))}>+</button>
              </div>
              <select className="input" style={{ width: "auto" }} value={packMethod} onChange={(e) => setPackMethod(e.target.value as "cash" | "upi")}>
                <option value="cash">Cash</option>
                <option value="upi">UPI</option>
              </select>
            </div>
            <div className="muted mt8" style={{ fontSize: 12.5 }}>
              Any number of cycles, e.g. 6 months × 4/month = 24. Top-ups ADD to unused cycles, never replace them.
            </div>
            {student.credits > 0 && (
              <div className="chip-toggle mt10">
                <div>
                  <div className="h-sm">Apply credits</div>
                  <div className="muted" style={{ fontSize: "12px" }}>{fmt(packCreditCover)}</div>
                </div>
                <Switch on={packApplyCredits} onToggle={() => setPackApplyCredits(!packApplyCredits)} />
              </div>
            )}
            <button className="btn mt10" disabled={packBusy} onClick={doSellPack}>
              {packBusy ? "Recording…" : `Sell ${packCycles} cycles — ₹${packCycles * CYCLE_RATES[packSvc] - (packApplyCredits ? packCreditCover : 0)}${packApplyCredits && packCreditCover > 0 ? " + credit" : ""}`}
            </button>
          </div>
        </>
      )}

      <div className="sec-title mt20">Bag</div>
      <div className="card pad mt10">
        {activeBag ? (
          <>
            <div className="between">
              <span className="h-sm mono" style={{ fontSize: 18 }}>{activeBag.code}</span>
              <span className="pill">{activeBag.complimentary ? "Complimentary" : fmt(activeBag.price)}</span>
            </div>
            <div className="muted mt4" style={{ fontSize: 12 }}>Issued {dateStr(activeBag.issuedAt)}</div>
            <div className="row gap8 mt12">
              {staffRole >= 2 && (
                <button className="btn xs sec" disabled={editBagBusy} onClick={() => doEditBagCode(activeBag.id, activeBag.code)}>{editBagBusy ? "Updating…" : "Change ID"}</button>
              )}
              <button className="btn xs sec" disabled={reissueBusy} onClick={() => doReissue(activeBag.id, activeBag.code)}>{reissueBusy ? "Reissuing…" : "Lost — reissue"}</button>
              {staffRole >= 2 && (
                <button className="btn xs sec" disabled={releaseBusy} style={{ color: "var(--red)" }} onClick={() => doReleaseBag(activeBag.id, activeBag.code)}>
                  {releaseBusy ? "Releasing…" : "Student left"}
                </button>
              )}
            </div>
            <div className="muted mt8" style={{ fontSize: 11.5 }}>
              <strong>Lost — reissue</strong> prints a new bag with the same number: {activeBag.code} is
              their customer ID and stays with them. If the old bag turns up, destroy it rather than
              returning it to stock. <strong>Student left</strong> is the only action that frees
              {" "}{activeBag.code} for somebody else.
            </div>
          </>
        ) : (
          <>
            <div className="muted" style={{ fontSize: 13 }}>
              {bagIsFree
                ? "No bag issued yet — complimentary with their plan."
                : subscribedNow
                  ? "No active bag. Issue a replacement below."
                  : "No active bag. Walk-in bags are sold — the free one comes with a plan."}
            </div>
            <button className="btn xs mt12" onClick={() => setShowBag(true)}>
              <Svg name="plus" size={13} /> {bagIsFree ? "Issue complimentary bag" : "Sell a bag"}
            </button>
          </>
        )}
        {student.bags.filter((b) => b.status !== "active").length > 0 && (
          <div style={{ marginTop: 12, paddingTop: 10, borderTop: "1px solid var(--line)" }}>
            {student.bags.filter((b) => b.status !== "active").map((b) => (
              <div key={b.id} className="kv">
                <span className="k mono">{b.code}</span>
                <span className="muted" style={{ fontSize: 12 }}>{b.status} · {dateStr(b.issuedAt)}</span>
              </div>
            ))}
          </div>
        )}
      </div>

      {student.orders.length > 0 && (
        <>
          <div className="sec-title mt20">Order history</div>
          {student.orders.slice(0, 12).map((o) => (
            <button key={o.id} className="card-btn mt10" onClick={() => router.push(`/s/orders/${o.id}`)}>
              <div className="grow">
                <div className="h-sm"># {o.id.slice(-4)}</div>
                <div className="muted mt4" style={{ fontSize: "13px" }}>{dateStr(o.createdAt)} · {fmt(o.total)}</div>
              </div>
              <span className={`pill st-${o.status}`}>{STATUS_LABEL[o.status] || o.status}</span>
            </button>
          ))}
        </>
      )}

      {/* Compensation history */}
      {student.compensations.length > 0 && (
        <>
          <div className="sec-title mt20">Compensation history</div>
          {student.compensations.map((c) => (
            <div key={c.id} className="card pad mt10">
              <div className="kv" style={{ padding: 0 }}>
                <span className="k">{KIND_LABEL[c.kind] || c.kind} · {c.method}</span>
                <span className="mono">{fmt(c.amount)}</span>
              </div>
              {c.comment && <div className="muted" style={{ fontSize: "12px", marginTop: "4px" }}>{c.comment}</div>}
              <div className="muted" style={{ fontSize: "11.5px", marginTop: "3px" }}><TimeAgo at={c.at} /></div>
            </div>
          ))}
        </>
      )}

      {/* Danger zone */}
      {staffRole >= 3 && (
        <>
          <div className="sec-title mt20">Danger zone</div>
          <div className="card pad mt10" style={{ borderColor: "var(--red)" }}>
            <div className="h-sm">Erase account</div>
            <div className="muted mt4" style={{ fontSize: 12.5 }}>
              Anonymises this student — name and phone are scrubbed, they can no longer sign in. Their orders
              and payments stay (accounting requires them) but show as &quot;Deleted student&quot;. Irreversible.
              Blocked automatically while an order is in progress.
            </div>
            <button className="btn xs mt12" style={{ color: "var(--red)" }} onClick={() => setShowErase(true)}>
              Erase account
            </button>
          </div>
        </>
      )}

      {/* Credit usage */}
      {student.creditUses.length > 0 && (
        <>
          <div className="sec-title mt20">Credit usage</div>
          <div className="list">
            {student.creditUses.slice(0, 10).map((u) => (
              <div key={u.id} className="list-item">
                <div className="grow">
                  <div style={{ fontSize: 14 }}>{u.orderId ? "Used on order #" + u.orderId.slice(-4) : "Used towards a bill"}</div>
                  <div className="muted" style={{ fontSize: 12 }}>{dateStr(u.at)}</div>
                </div>
                <span className="mono" style={{ color: "var(--red)" }}>−{fmt(u.amount)}</span>
              </div>
            ))}
          </div>
        </>
      )}

      {/* Compensation sheet */}
      {/* Wallet top-up sheet */}
      <Sheet open={showTopUp} onClose={() => setShowTopUp(false)}>
        <div className="pad">
          <h2 style={{ marginBottom: "6px" }}>Add money to wallet</h2>
          <p className="muted" style={{ fontSize: "13px", marginBottom: "14px" }}>
            Collect the money first — it becomes spendable credit for {student.name}.
          </p>
          <div className="field">
            <label>Amount (₹)</label>
            <input className="input" type="number" inputMode="numeric" placeholder="e.g. 500" value={tuAmount || ""} onChange={(e) => setTuAmount(Number(e.target.value))} />
          </div>
          <div className="field">
            <label>Received by</label>
            <Seg<"cash" | "upi"> options={[["upi", "UPI"], ["cash", "Cash"]]} value={tuMethod} onChange={setTuMethod} />
          </div>
          <button className="btn mt12" onClick={doTopUp} disabled={tuLoading || !tuAmount}>
            <Svg name="check" size={18} /> {tuLoading ? "Adding…" : `Confirm ₹${tuAmount || 0} received`}
          </button>
        </div>
      </Sheet>

      {/* Walk-in order sheet */}
      <Sheet open={showWalkIn} onClose={() => setShowWalkIn(false)}>
        <div className="pad">
          <h2 style={{ marginBottom: "6px" }}>New walk-in order</h2>
          <p className="muted" style={{ fontSize: "13px", marginBottom: "14px" }}>
            Counted &amp; tagged in one step — for students who didn&apos;t pre-book.
          </p>
          <div className="field">
            <label>Service</label>
            <select
              className="input"
              value={wiService}
              onChange={(e) => {
                const next = e.target.value;
                setWiService(next);
                setWiQty({});
                // Can't burn a cycle on a service the plan doesn't include —
                // force it off rather than let "other services" silently try
                // to consume a bucket that isn't there.
                if (!planBucketServices.includes(next)) setWiUseCycle(false);
                else if (subHasCycles) setWiUseCycle(true);
              }}
            >
              {visibleServiceKeys.map((k) => <option key={k} value={k}>{rates[k].label}</option>)}
            </select>
            {hasRestrictedPlanServices && (
              <button
                type="button"
                className="link"
                style={{ fontSize: 12.5, marginTop: 6, background: "none", border: "none", padding: 0, color: "var(--teal)", cursor: "pointer" }}
                onClick={() => {
                  const goingToAll = !showAllServices;
                  setShowAllServices(goingToAll);
                  if (!goingToAll) {
                    // Back to the plan's own service(s) — reset to the first
                    // bucket service, same as opening the sheet fresh.
                    setWiService(planBucketServices[0]);
                    setWiQty({});
                    setWiUseCycle(true);
                  }
                }}
              >
                {showAllServices ? "Back to plan services" : "Check other services"}
              </button>
            )}
            {/* Owner, 2026-12: staff kept giving Wash & Iron to Bronze
                (Wash & Fold only) students — the dropdown already restricted
                to the plan's own service(s), but nothing SHOUTED when "Check
                other services" was used to step outside that. Spell it out
                in plain words, not just a filtered list, so this isn't missed. */}
            {hasRestrictedPlanServices && !planBucketServices.includes(wiService) && (
              <div
                className="mt8"
                style={{ background: "#fdecea", color: "#9a1c1c", border: "1.5px solid #e2a1a1", borderRadius: 8, padding: "8px 10px", fontSize: 13, fontWeight: 700 }}
              >
                ⚠ Not included in {tierPill?.name || "this"} plan — charge for it separately, don&apos;t use a free cycle.
              </div>
            )}
          </div>
          {wiCycleBased ? (
            <div className="between" style={{ padding: "7px 0" }}>
              <span style={{ fontSize: 14 }}>
                Cycles <span className="muted" style={{ fontSize: 12 }}>₹{CYCLE_RATES[wiService]} each · {CYCLE_KG_LIMIT * wiCycles} kg allowance</span>
              </span>
              <div className="step"><div className="qty">
                <button onClick={() => setWiCycles((c) => Math.max(1, c - 1))}>−</button>
                <span>{wiCycles}</span>
                <button onClick={() => setWiCycles((c) => Math.min(10, c + 1))}>+</button>
              </div></div>
            </div>
          ) : (
            wiItems.map(([label, price]) => (
              <div key={label} className="between" style={{ padding: "7px 0" }}>
                <span style={{ fontSize: 14 }}>{label} <span className="muted" style={{ fontSize: 12 }}>₹{wiExpressPerPiece ? expressItemRate(price) : price}</span></span>
                <div className="step"><div className="qty">
                  <button onClick={() => setWiQty({ ...wiQty, [label]: Math.max(0, (wiQty[label] || 0) - 1) })}>−</button>
                  <span>{wiQty[label] || 0}</span>
                  <button onClick={() => setWiQty({ ...wiQty, [label]: (wiQty[label] || 0) + 1 })}>+</button>
                </div></div>
              </div>
            ))
          )}
          {wiCycleBased && (
            <div className="field mt8">
              <label>Weight (kg) — required</label>
              <input className="input" type="number" step="0.1" required value={wiWeight || ""} onChange={(e) => setWiWeight(Number(e.target.value))} />
            </div>
          )}
          {subHasCycles && (
            <div className="chip-toggle" style={{ marginBottom: "12px" }}>
              <div>
                <div className="h-sm">Use a plan cycle</div>
                <div className="muted" style={{ fontSize: "12px" }}>Burns a {rates[wiService]?.label} cycle from their plan</div>
              </div>
              <Switch on={wiUseCycle} onToggle={() => setWiUseCycle(!wiUseCycle)} />
            </div>
          )}
          {!wiUseCycle && gstEnabled && !wiCycleBased && (
            <div className="chip-toggle" style={{ marginBottom: "12px" }}>
              <div>
                <div className="h-sm">Bill without GST</div>
                <div className="muted" style={{ fontSize: "12px" }}>Recorded, no tax invoice</div>
              </div>
              <Switch on={wiNoGst} onToggle={() => setWiNoGst(!wiNoGst)} />
            </div>
          )}
          {expressEnabled && (
            <div className="chip-toggle" style={{ marginBottom: "12px" }}>
              <div>
                <div className="h-sm">Urgent (same day)</div>
                <div className="muted" style={{ fontSize: "12px" }}>
                  {wiUseCycle
                    ? `Cycle already covers the wash — only the flat ₹${collegeExpressFee(wiService, collegeExpressOverride)} same-day fee is charged, in cash`
                    : wiCycleBased
                      ? `Flat ₹${collegeExpressFee(wiService, collegeExpressOverride)} — same-day turnaround`
                      : "50% more per piece — same-day turnaround"}
                </div>
              </div>
              <Switch on={wiExpress} onToggle={() => setWiExpress(!wiExpress)} />
            </div>
          )}
          <div className="card pad" style={{ background: "var(--teal-tint)" }}>
            <div className="kv"><span className="k">Pieces</span><span className="mono">{wiPieces}</span></div>
            <div className="kv"><span className="k">Subtotal</span><span className="mono">{fmt(wiSubtotal)}</span></div>
            {wiUseCycle ? (
              <div className="kv total"><span>{wiExpress ? "Cycle covered + urgent cash premium" : "Covered by plan cycle"}</span><span className="mono">{wiExpress ? "cash on collection" : fmt(0)}</span></div>
            ) : (
              <div className="kv total"><span>Est. total</span><span className="mono">{fmt(wiSubtotal + wiExpressSurcharge + wiGst)}</span></div>
            )}
          </div>
          {/* wiPieces is ALWAYS 0 for a cycle service (washFold/washIron) —
              gating on it left Place order permanently disabled for the two
              main services at the counter. Same bug, same fix, as the
              customer pre-book button. */}
          <button className="btn mt16" onClick={doWalkIn} disabled={wiLoading || (!wiCycleBased && wiPieces === 0) || (wiCycleBased && !wiWeight)}>
            <Svg name="check" size={18} /> {wiLoading ? "Creating…" : "Create & receive order"}
          </button>
        </div>
      </Sheet>

      {/* Cancel a plan (Admin+) */}
      {/* Correct cycles used, per service bucket (Admin+) */}
      <Sheet open={showCycleEdit} onClose={() => setShowCycleEdit(false)}>
        <div className="pad">
          <h2 style={{ marginBottom: "6px" }}>Correct cycles used</h2>
          <div className="muted" style={{ fontSize: "12.5px", marginBottom: "14px" }}>
            Sets exactly how many cycles have been used, per service — for fixing an import or a
            counter mistake, not for normal use (orders burn cycles automatically).
          </div>
          {(student.subscription?.buckets ?? []).map((b) => {
            const val = cycleEdits[b.service] ?? b.used;
            return (
              <div key={b.service} className="field">
                <label>{b.label} <span className="muted">(max {b.cycles})</span></label>
                <div className="qty">
                  <button onClick={() => setCycleEdits({ ...cycleEdits, [b.service]: Math.max(0, val - 1) })}>−</button>
                  <span className="mono">{val}</span>
                  <button onClick={() => setCycleEdits({ ...cycleEdits, [b.service]: Math.min(b.cycles, val + 1) })}>+</button>
                </div>
              </div>
            );
          })}
          <button className="btn mt16" onClick={doAdjustCycles} disabled={cycleEditBusy}>
            {cycleEditBusy ? "Saving…" : "Save"}
          </button>
        </div>
      </Sheet>

      <Sheet open={showCancel} onClose={() => setShowCancel(false)}>
        <div className="pad">
          <h2 style={{ marginBottom: "6px" }}>Cancel plan</h2>
          <div className="muted" style={{ fontSize: "12.5px", marginBottom: "14px" }}>
            Ends &quot;{student.subscription?.plan}&quot; immediately. The reason is sent to the student
            and kept on record.
          </div>

          {cyclesLeft > 0 && (
            <div className="card pad" style={{ background: "var(--amber-soft)", borderColor: "#f2e2c4", marginBottom: "14px" }}>
              <span style={{ fontSize: "12.5px", color: "var(--amber)" }}>
                {cyclesLeft} unused cycle{cyclesLeft === 1 ? "" : "s"} will be forfeited. Cancelling refunds
                nothing on its own — issue a refund or compensation separately if money is owed back.
              </span>
            </div>
          )}

          <div className="field">
            <label>Reason <span style={{ color: "var(--red)" }}>*</span></label>
            <textarea
              className="input"
              rows={3}
              placeholder="e.g. Student left the campus mid-term"
              value={cancelReason}
              onChange={(e) => setCancelReason(e.target.value)}
            />
          </div>

          <button className="btn mt12" onClick={doCancel} disabled={cancelBusy || cancelReason.trim().length < 3}>
            <Svg name="check" size={18} /> {cancelBusy ? "Cancelling…" : "Cancel this plan"}
          </button>
        </div>
      </Sheet>

      {/* Change plan mid-term */}
      <Sheet open={showUpgrade} onClose={() => setShowUpgrade(false)}>
        <div className="pad">
          <h2 style={{ marginBottom: "6px" }}>Change plan</h2>
          <div className="muted" style={{ fontSize: "12.5px", marginBottom: "16px" }}>
            Only the price difference is collected. Cycles they&apos;ve already used stay used —
            moving plan doesn&apos;t hand back washes they&apos;ve had.
          </div>
          <div className="field">
            <label>New plan</label>
            <select className="input" style={{ height: 42 }} value={upgradePlanId} onChange={(e) => setUpgradePlanId(e.target.value)}>
              {upgradeOptions.map((p) => (
                <option key={p.id} value={p.id}>{p.name} — {fmt(p.gross)}</option>
              ))}
            </select>
          </div>
          <div className="field">
            <label>Payment method</label>
            <Seg<"cash" | "upi"> options={[["cash", "Cash"], ["upi", "UPI"]]} value={upgradeMethod} onChange={setUpgradeMethod} />
          </div>
          <div className="muted" style={{ fontSize: 12, marginBottom: 12 }}>
            A downgrade is refused here — handle refunds at the counter rather than automatically.
            If the tier letter changes, issue a new bag afterwards (that swap is free).
          </div>
          <button className="btn" onClick={doUpgrade} disabled={upgradeBusy || !upgradePlan}>
            <Svg name="check" size={18} /> {upgradeBusy ? "Saving…" : "Collect difference & change plan"}
          </button>
        </div>
      </Sheet>

      {/* Issue / sell a bag */}
      <Sheet open={showBag} onClose={() => setShowBag(false)}>
        <div className="pad">
          <h2 style={{ marginBottom: "6px" }}>{bagIsFree ? "Issue complimentary bag" : "Sell a bag"}</h2>
          <div className="muted" style={{ fontSize: "12.5px", marginBottom: "16px" }}>
            The code is allocated automatically from {student.subscription?.active ? "their plan tier" : "the walk-in series"} and
            printed on the bag. It is never reused, so write it on the bag before handing it over.
          </div>
          {!bagIsFree && (
            <>
              <div className="field">
                <label>Price</label>
                <input className="input" type="number" value={bagPrice || ""} onChange={(e) => setBagPrice(Number(e.target.value))} />
              </div>
              <div className="field">
                <label>Payment method</label>
                <Seg<"cash" | "upi"> options={[["cash", "Cash"], ["upi", "UPI"]]} value={bagMethod} onChange={setBagMethod} />
              </div>
              <div className="muted" style={{ fontSize: 12, marginBottom: 12 }}>
                Posts as a counter payment, so it lands in today&apos;s cash reconciliation.
              </div>
            </>
          )}
          <button className="btn" onClick={doIssueBag} disabled={bagBusy || (!bagIsFree && bagPrice <= 0)}>
            <Svg name="check" size={18} /> {bagBusy ? "Issuing…" : bagIsFree ? "Issue bag" : `Take ${fmt(bagPrice)} & issue`}
          </button>
        </div>
      </Sheet>

      {/* Assign a plan (Manager+) */}
      <Sheet open={showAssign} onClose={() => setShowAssign(false)}>
        <div className="pad">
          <h2 style={{ marginBottom: "6px" }}>Assign a plan</h2>
          <p className="muted" style={{ fontSize: "13px", marginBottom: "14px" }}>
            Activates immediately for {student.name}. Collect the payment first.
          </p>
          <div className="field">
            <label>Plan ({student.college?.name})</label>
            <select className="input" value={assignPlanId} onChange={(e) => setAssignPlanId(e.target.value)}>
              {plans.map((p) => (
                <option key={p.id} value={p.id}>{p.name} — {fmt(p.gross)}</option>
              ))}
            </select>
          </div>
          {assignPlan && (
            <div className="card pad" style={{ background: "var(--teal-tint)" }}>
              {assignPlan.buckets.map((b) => (
                <div key={b.service} className="kv"><span className="k">{b.label}</span><span className="mono">{b.cycles} × {CYCLE_KG_LIMIT} kg</span></div>
              ))}
              <div className="kv total"><span>To collect{assignPlan.gstApplies ? " (incl. GST)" : ""}</span><span className="mono">{fmt(assignPlan.gross)}</span></div>
            </div>
          )}
          <div className="field mt16">
            <label>Paid by</label>
            <Seg<"cash" | "upi">
              options={[["upi", "UPI"], ["cash", "Cash"]]}
              value={assignMethod}
              onChange={setAssignMethod}
            />
          </div>
          {assignMethod === "upi" && assignPlan && paymentUpiId && (
            <div className="card pad mt10" style={{ textAlign: "center" }}>
              <Qr
                text={upiLink(paymentUpiId, paymentPayeeName, (assignPlan.gross || 0) - (assignApplyCredits ? assignCreditCover : 0), `${assignPlan.name} — ${student.name}`)}
                size={180}
              />
              <div className="muted mt8" style={{ fontSize: "12px" }}>Have {student.name} scan to pay</div>
            </div>
          )}
          {student.credits > 0 && (
            <div className="chip-toggle mt16">
              <div>
                <div className="h-sm">Apply credits</div>
                <div className="muted" style={{ fontSize: "12px" }}>{fmt(assignCreditCover)}</div>
              </div>
              <Switch on={assignApplyCredits} onToggle={() => setAssignApplyCredits(!assignApplyCredits)} />
            </div>
          )}
          <button className="btn mt16" onClick={doAssign} disabled={assignLoading || !assignPlan}>
            <Svg name="check" size={18} />{" "}
            {assignLoading
              ? "Activating…"
              : `Confirm ${fmt((assignPlan?.gross || 0) - (assignApplyCredits ? assignCreditCover : 0))}${assignApplyCredits && assignCreditCover > 0 ? " + credit" : ""} received & activate`}
          </button>
        </div>
      </Sheet>

      <Sheet open={showDetails} onClose={() => setShowDetails(false)}>
        <div className="h-md" style={{ padding: "0 4px 12px" }}>Edit details</div>
        <div className="field">
          <label>Name</label>
          <input className="input" value={details.name} onChange={(e) => setDetails({ ...details, name: e.target.value })} />
        </div>
        {staffRole >= 3 && (
        <div className="field">
          <label>Campus</label>
          <select className="input" value={details.collegeId} onChange={(e) => setDetails({ ...details, collegeId: e.target.value })}>
            {colleges.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
          {/* Said up front rather than after they press Save, because the
              refusal is a rule about plans, not a validation slip. */}
          {student.subscription?.active && details.collegeId !== (student.college?.id ?? "") && (
            <div className="muted mt4" style={{ fontSize: 12, color: "var(--red)" }}>
              Their plan belongs to the current campus. Cancel it first, then move them.
            </div>
          )}
        </div>
        )}
        <button className="btn" onClick={doSaveDetails} disabled={detailsBusy || details.name.trim().length < 2}>
          {detailsBusy ? "Saving…" : "Save details"}
        </button>
      </Sheet>

      <Sheet open={showPhoneEdit} onClose={() => setShowPhoneEdit(false)}>
        <div className="h-md" style={{ padding: "0 4px 12px" }}>Change registered number</div>
        <div className="muted" style={{ fontSize: "12.5px", padding: "0 4px 14px" }}>
          Students can't change this themselves — verify their identity before updating it.
        </div>
        <div className="field">
          <label>New mobile number</label>
          <input
            className="input"
            inputMode="numeric"
            maxLength={10}
            value={newPhone}
            onChange={(e) => setNewPhone(e.target.value.replace(/\D/g, "").slice(-10))}
          />
        </div>
        <button className="btn" onClick={doPhoneChange} disabled={phoneLoading || newPhone.length !== 10}>
          {phoneLoading ? "Saving…" : "Save new number"}
        </button>
      </Sheet>

      <Sheet open={showComp} onClose={() => setShowComp(false)}>
        <div className="h-md" style={{ padding: "0 4px 12px" }}>Issue compensation</div>
        <div className="field">
          <label>Kind</label>
          <select className="input" value={comp.kind} onChange={(e) => setComp({ ...comp, kind: e.target.value })}>
            <option value="damage">Damage</option><option value="stain">Stain / re-do</option>
            <option value="missing">Missing item</option><option value="goodwill">Goodwill</option>
            <option value="manual">Adjustment</option>
          </select>
        </div>
        <div className="field">
          <label>Amount (₹)</label>
          <input className="input" type="number" min={0} value={comp.amount || ""} onChange={(e) => setComp({ ...comp, amount: Number(e.target.value) })} />
          {/* Owner, Sep 23: compensation is store credit only now, capped at
              ₹2,000 for staff below Admin — over that, submitCompensation
              itself rejects it with "needs Admin approval" (server-enforced,
              this is just telling staff up front instead of after a click). */}
          {comp.amount > 2000 && staffRole < 3 && (
            <div className="muted" style={{ fontSize: 12.5, marginTop: 4 }}>Over ₹2,000 needs Admin approval — an Admin or the Owner must submit this.</div>
          )}
        </div>
        <div className="field">
          <label>Comment</label>
          <input className="input" placeholder="Visible to the student" value={comp.comment} onChange={(e) => setComp({ ...comp, comment: e.target.value })} />
        </div>
        <button className="btn" onClick={doComp} disabled={compBusy || comp.amount <= 0}><Svg name="gift" size={16} /> {compBusy ? "Issuing…" : "Issue compensation"}</button>
      </Sheet>

      <Sheet open={showErase} onClose={() => setShowErase(false)}>
        <div className="h-md" style={{ padding: "0 4px 4px", color: "var(--red)" }}>Erase {student.name}&apos;s account?</div>
        <div className="muted" style={{ padding: "0 4px 12px", fontSize: 12.5 }}>
          This cannot be undone from here. Their name and phone number are scrubbed and they'll no longer be
          able to sign in. Orders and payments stay on record for accounting, shown as "Deleted student".
        </div>
        <div className="field">
          <label>Reason (required, for the audit log)</label>
          <input className="input" placeholder="e.g. Graduated, requested erasure" value={eraseReason} onChange={(e) => setEraseReason(e.target.value)} />
        </div>
        <button className="btn" style={{ background: "var(--red)" }} onClick={doErase} disabled={eraseBusy || eraseReason.trim().length < 3}>
          {eraseBusy ? "Erasing…" : "Erase account permanently"}
        </button>
      </Sheet>
    </div>
  );
}

/* Formatting helpers — same output as the prototype. */
/* Whole rupees stay whole; anything fractional shows exactly two decimals
   (₹1.10, ₹118.50) — never ₹1.1 or ₹1,234.567. */
export const fmt = (n: number | unknown) => {
  const v = Number(n || 0);
  const x = Number.isFinite(v) ? v : 0;
  return "₹" + x.toLocaleString("en-IN", Number.isInteger(x) ? undefined : { minimumFractionDigits: 2, maximumFractionDigits: 2 });
};

export function timeAgo(t: Date | number) {
  const ts = typeof t === "number" ? t : t.getTime();
  const d = Date.now() - ts;
  const m = Math.floor(d / 60000);
  if (m < 1) return "just now";
  if (m < 60) return m + "m ago";
  const h = Math.floor(m / 60);
  if (h < 24) return h + "h ago";
  const dd = Math.floor(h / 24);
  if (dd < 30) return dd + "d ago";
  return new Date(ts).toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "Asia/Kolkata" });
}

/* timeZone pinned to IST: this is rendered both on the server (SSR, whatever
   TZ the host process runs in) and again on hydration in the viewer's own
   browser — for a viewer whose device TZ differs from the server's, a
   timestamp near midnight falls on a different calendar day in each render,
   so the two don't match and React throws it away as a hydration error
   (#418). The whole business is India-only, so IST is always correct here,
   not just "whichever TZ happened to render it". */
export const dateStr = (t: Date | number) =>
  new Date(t).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kolkata" });

export const initials = (name?: string | null) =>
  (name || "?").split(" ").map((w) => w[0]).slice(0, 2).join("").toUpperCase();

export const STATUS_LABEL: Record<string, string> = {
  draft: "Draft", received: "Received", processing: "Processing", ready: "Ready", collected: "Collected", cancelled: "Cancelled",
};

/* Loyalty by lifetime pieces washed.

   NOT Bronze/Silver/Gold — those are PLAN TIERS, and they decide the letter on
   the student's bag. Using the same three words for both put a "Bronze" pill
   next to a Silver plan on the very same card, which reads as a data error and
   is impossible for staff to interpret at a counter. Distinct words, so the
   two ideas can sit side by side without arguing. */
export function loyaltyBadge(pieces: number) {
  if (pieces >= 150) return { name: "Regular", bg: "#f6edd2", fg: "#8a6d12" };
  if (pieces >= 50) return { name: "Returning", bg: "#eceef1", fg: "#5b6570" };
  return { name: "New", bg: "#f2e4d8", fg: "#8a5a34" };
}

/** Plan-tier colors for the "which plan is this student on" badge staff see
 *  right after scanning their QR at intake — distinct from loyaltyBadge
 *  above, which is about lifetime pieces, not which plan they're on. */
export function tierBadge(tier: "bronze" | "silver" | "gold" | null) {
  if (tier === "gold") return { name: "Gold", bg: "#fdf0cf", fg: "#8a6d12" };
  if (tier === "silver") return { name: "Silver", bg: "#e8eaed", fg: "#4b5563" };
  if (tier === "bronze") return { name: "Bronze", bg: "#f3e2d3", fg: "#8a5a34" };
  return null;
}

export function upiLink(upiId: string, payeeName: string, amount: number, note: string) {
  return `upi://pay?pa=${encodeURIComponent(upiId)}&pn=${encodeURIComponent(payeeName || "FabricFold")}&am=${encodeURIComponent(Number(amount).toFixed(2))}&cu=INR&tn=${encodeURIComponent(note || "FabricFold")}`;
}

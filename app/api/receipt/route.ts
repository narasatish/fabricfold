/* View an uploaded staff-only photo: local dev files redirect to /uploads;
   Supabase keys get a short-lived signed URL. Staff-only, scoped to the
   owning record's own campus — keys are derived from an upload path, not
   secret, so any staff member guessing/reusing one used to be able to view
   another campus's files.
   Serves two unrelated upload sources that happen to share this bucket/route:
   expense receipts (Expense.receiptKey) and order intake/cancel photos
   (Order.intakePhotos / Order.cancelPhotos, see app/api/upload/intake). */
import { db } from "@/lib/db";
import { requireStaff, assertSameCollege } from "@/lib/auth";

export async function GET(req: Request) {
  let staff;
  try {
    staff = await requireStaff(1);
  } catch {
    return new Response("unauthorized", { status: 401 });
  }
  const key = new URL(req.url).searchParams.get("key") || "";
  if (!key) return new Response("no key", { status: 400 });

  /* Found 2026-09-05: `if (expense)` skipped the campus check entirely when
     no Expense row referenced this key — an orphaned upload (the upload
     step succeeded but the Expense record was never created or was later
     deleted), or simply a typo'd/guessed key. Since this file's own comment
     already says receipt keys are "not secret," a key with no matching
     Expense was servable to ANY staff member at ANY campus with no check at
     all — exactly the IDOR this route exists to close. Fail closed instead:
     no matching Expense row means no basis to authorize the view. */
  const expense = await db.expense.findFirst({ where: { receiptKey: key }, select: { collegeId: true } });
  let collegeId: string | null | undefined;
  if (expense) {
    collegeId = expense.collegeId;
  } else {
    /* Found 2026-11-29: that same fail-closed fix 404'd every order intake/
       cancel photo too, since they're never Expense rows — they're stored
       as JSON keys on Order.intakePhotos/cancelPhotos. Same ownership check,
       different table: find the order that actually holds this key. */
    const order = await db.order.findFirst({
      where: { OR: [{ intakePhotos: { array_contains: key } }, { cancelPhotos: { array_contains: key } }] },
      select: { collegeId: true },
    });
    if (!order) return new Response("not found", { status: 404 });
    collegeId = order.collegeId;
  }
  try {
    assertSameCollege(staff, collegeId);
  } catch {
    return new Response("unauthorized", { status: 401 });
  }

  if (key.startsWith("local/")) {
    return Response.redirect(new URL("/uploads/receipts/" + key.slice(6), req.url), 302);
  }
  const supaUrl = process.env.SUPABASE_URL, supaKey = process.env.SUPABASE_SERVICE_KEY;
  if (!supaUrl || !supaKey) return new Response("storage not configured", { status: 503 });
  const bucket = process.env.SUPABASE_BUCKET || "receipts";
  const res = await fetch(`${supaUrl}/storage/v1/object/sign/${bucket}/${key}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${supaKey}`, apikey: supaKey, "Content-Type": "application/json" },
    body: JSON.stringify({ expiresIn: 600 }),
  });
  if (!res.ok) return new Response("sign failed", { status: 502 });
  const j = (await res.json()) as { signedURL: string };
  return Response.redirect(supaUrl + "/storage/v1" + j.signedURL, 302);
}

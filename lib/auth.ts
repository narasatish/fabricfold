import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { SignJWT, jwtVerify } from "jose";
import { db } from "./db";

/* Found live 2026-09-17: falling back to a public, hardcoded string when
   AUTH_SECRET is unset fails OPEN — every staff and student session is
   signed with the exact same well-known string, forgeable by anyone who
   reads this file (it's open source in the sense that anyone with repo
   access, or a decompiled build, can read "dev-secret"). Compare
   lib/cron-auth.ts's isCronRequest(), which correctly fails CLOSED (rejects
   every request) when its own secret is unset — the same class of
   misconfiguration (a forgotten Render env var) should never have a WORSE
   outcome for the session cookie that gates every /s and /c page than it
   does for a cron endpoint. A missing secret in development still falls
   back (nobody wants local dev blocked on setting a real secret), but
   production refuses to boot with a forgeable session key at all. */
if (process.env.NODE_ENV === "production" && !process.env.AUTH_SECRET) {
  throw new Error("AUTH_SECRET is not set — refusing to start with a forgeable session-signing key in production.");
}
const SECRET = new TextEncoder().encode(process.env.AUTH_SECRET || "dev-secret");
const COOKIE = "ff_session";

export type Session =
  | { mode: "customer"; studentId: string; epoch?: number }
  | { mode: "staff"; staffId: string; role: number; epoch?: number };

// Owner, Sep 2026: "once students logged in it should stay until user
// logout" — a signed-in device should keep working for the long haul, not
// quietly bounce someone to /login weeks later. 365d rather than something
// unbounded: the JWT still carries a real expiry (a forever-valid token is a
// forever-valid credential if it's ever intercepted), and requireStaff/
// requireStudent already re-check the DB on every request — deactivation,
// a role change, or "sign out everywhere" (sessionEpoch) still end access
// immediately regardless of how much of the year is left on the token.
const SESSION_LIFETIME = "365d";
const SESSION_MAX_AGE = 60 * 60 * 24 * 365;

export async function createSession(s: Session) {
  const jwt = await new SignJWT(s as unknown as Record<string, unknown>)
    .setProtectedHeader({ alg: "HS256" })
    .setExpirationTime(SESSION_LIFETIME)
    .sign(SECRET);
  const jar = await cookies();
  jar.set(COOKIE, jwt, {
    httpOnly: true,               // JS on the page can never read the session
    sameSite: "lax",              // not sent on cross-site POSTs (CSRF hardening)
    secure: process.env.NODE_ENV === "production", // HTTPS-only in production
    path: "/",
    maxAge: SESSION_MAX_AGE,
  });
}

export async function clearSession() {
  const jar = await cookies();
  jar.delete(COOKIE);
}

export async function getSession(): Promise<Session | null> {
  try {
    const jar = await cookies();
    const tok = jar.get(COOKIE)?.value;
    if (!tok) return null;
    const { payload } = await jwtVerify(tok, SECRET);
    return payload as unknown as Session;
  } catch {
    return null;
  }
}

export async function requireStudent() {
  const s = await getSession();
  if (!s || s.mode !== "customer") throw new AuthError("Not signed in");
  const stu = await db.student.findUnique({ where: { id: s.studentId }, include: { subscription: true, college: true } });
  if (!stu) throw new AuthError("Account not found");
  /* Revocation check. Free: this row was loaded anyway. A token issued before
     the last "sign out everywhere" carries a stale epoch and is refused, which
     is what makes that button mean something. Tokens predating the feature
     have no epoch and are treated as epoch 0, so nobody is logged out by the
     upgrade itself. */
  if ((s.epoch ?? 0) !== stu.sessionEpoch) throw new AuthError("Session ended — please sign in again");
  /* A deactivated college (setCollegeActive, Owner-only) must be a REAL,
     instant kill switch — not just "no new registrations". Every student
     action goes through this one checkpoint, so refusing here is enough to
     stop an already-logged-in student's very next request the moment the
     Owner turns a campus off, with nothing else to remember to check. */
  if (!stu.college.active) throw new AuthError("This campus is temporarily unavailable — please check with the counter.");
  return stu;
}

/* Found 2026-10-28 via a real Sentry alert ("Not signed in" crashing
   /c/profile): app/c/layout.tsx already calls requireStudent() wrapped in
   try/catch, redirecting AuthError to /login — the correct pattern. Every
   individual page under /c calls requireStudent() AGAIN directly (to get
   the full student row for its own use), but none of them had the same
   try/catch — so a session that expires/gets revoked in the gap between
   the layout's check and the page's own render (routine: cookie expiry,
   "sign out everywhere" from another device, a stale tab surviving a
   deploy) threw straight out of the page's Server Component render. Next's
   App Router error boundary (app/error.tsx) caught it and showed the
   generic broken-error screen instead of a quiet bounce to /login — and
   reported it to Sentry and this app's own error-digest as a real bug,
   twice, on every occurrence. Not rare: any student with an open tab is
   one revoked session away from hitting this on their very next tap.

   Every `const student = await requireStudent();` at the top of a /c
   page should use this instead — same return value, same shape, but
   redirects instead of crashing. */
export async function requireStudentOrRedirect() {
  try {
    return await requireStudent();
  } catch (e) {
    if (e instanceof AuthError) redirect("/login");
    throw e;
  }
}

/** Role levels: 1 Counter · 2 Manager · 3 Admin · 4 Owner — enforced HERE, server-side. */
export async function requireStaff(minRole = 1) {
  const s = await getSession();
  if (!s || s.mode !== "staff") throw new AuthError("Not signed in");
  const st = await db.staff.findUnique({ where: { id: s.staffId }, include: { college: true } });
  if (!st) throw new AuthError("Account not found");
  /* Checked on EVERY request, not just at sign-in. Deactivation bumps the
     epoch too, but this is the backstop: a removed staff member must lose
     access mid-session, not whenever their token happens to expire. */
  if (!st.active) throw new AuthError("This staff account has been removed");
  /* Same instant kill switch as requireStudent() above: a campus-scoped
     staffer loses access the moment their campus is deactivated, not just
     new hires/registrations. collegeId: null (Owner/Admin, spans every
     campus) is exempt — see assertSameCollege's doc comment. */
  if (st.collegeId && st.college && !st.college.active) {
    throw new AuthError("This campus is temporarily unavailable — please check with the owner.");
  }
  if ((s.epoch ?? 0) !== st.sessionEpoch) throw new AuthError("Session ended — please sign in again");
  /* Role is read from the DATABASE, never from the token. A demoted staff
     member holding an old token must not keep Admin rights until it expires. */
  if (st.role < minRole) throw new AuthError("Not allowed for your role");
  return st;
}

/**
 * Enforces the campus boundary a college-scoped staff member must never
 * cross: a Staff row with `collegeId` set is confined to that campus, full
 * stop — even for a target reached by direct id (an order/student/bag/
 * complaint from another college), not just what the UI happens to show.
 * `collegeId: null` on the Staff row (Owner/Admin spanning every campus,
 * by design — see requireStaff) is the one case allowed through unchecked.
 *
 * Called with the STAFF row from requireStaff() and the collegeId the
 * target row actually belongs to. Throws the same AuthError shape as every
 * other guard, so callers don't need a separate error path.
 */
/** Business-wide config (default rates, GST, UPI/bank details, report email)
 *  affects EVERY campus, so a campus-scoped account may not change it. */
export function assertGlobalScope(st: { collegeId: string | null }) {
  if (st.collegeId) {
    throw new AuthError("This setting applies to every campus — only the owner account can change it");
  }
}

export function assertSameCollege(st: { collegeId: string | null }, targetCollegeId: string | null | undefined) {
  if (st.collegeId && st.collegeId !== targetCollegeId) {
    throw new AuthError("That's a different campus — not yours to change");
  }
}

/**
 * The session, but only if the account behind it can still sign in.
 *
 * getSession() answers "is the cookie validly signed?". That is not the same
 * as "may this person use the app": the staff row may have been removed, or
 * "sign out everywhere" may have bumped the epoch. Screens that decide where
 * to SEND someone (the login page, the two app layouts) need this stronger
 * question — otherwise a dead cookie bounces /login → /s → error → /login,
 * and the person is stuck until they clear cookies by hand.
 */
export async function liveSession(): Promise<Session | null> {
  const s = await getSession();
  if (!s) return null;
  try {
    if (s.mode === "staff") await requireStaff(1);
    else await requireStudent();
    return s;
  } catch (e) {
    if (e instanceof AuthError) return null;
    throw e;
  }
}

/** requireStaff + a named-tool check. The tool gate sits on top of the role
    floor, so a revoked manager is refused here even though their role would
    have passed — and a granted counter member gets through. */
export async function requireStaffPerm(key: import("./perms").PermKey) {
  const st = await requireStaff(1);
  const { staffCan, PERM_DEFS } = await import("./perms");
  if (!staffCan(st, key)) throw new AuthError(`Your account doesn't have "${PERM_DEFS[key].label}" — ask the owner`);
  return st;
}

export class AuthError extends Error {
  status = 401;
}

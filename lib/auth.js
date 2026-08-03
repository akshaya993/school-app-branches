import { jwtVerify } from "jose";

// Feature 13 MUST reuse this cookie name when it writes the real login.
const COOKIE_NAME = "session";

// Mirrors the CHECK constraint on profiles.role in db/schema.sql.
const VALID_ROLES = ["admin", "teacher", "parent", "bus"];

/**
 * Error that carries an HTTP status, so API routes can respond with the
 * correct code instead of a blanket 500.
 */
export class AuthError extends Error {
  constructor(message, status) {
    super(message);
    this.name = "AuthError";
    this.status = status;
  }
}

function getSecretKey() {
  const secret = process.env.JWT_SECRET || process.env.SESSION_SECRET;
  if (!secret) {
    throw new Error(
      "JWT_SECRET missing from .env.local - sessions cannot be verified"
    );
  }
  return new TextEncoder().encode(secret);
}

function readCookie(request, name) {
  // NextRequest gives us a parsed cookie jar.
  if (request?.cookies?.get) {
    const hit = request.cookies.get(name);
    if (!hit) return null;
    return typeof hit === "string" ? hit : hit.value;
  }

  // Plain Request fallback: parse the raw header ourselves.
  const header = request?.headers?.get?.("cookie");
  if (!header) return null;

  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) {
      return decodeURIComponent(part.slice(eq + 1).trim());
    }
  }
  return null;
}

/**
 * Read + verify the session cookie.
 * Returns { profileId, role, branchId } or null. NEVER throws for a bad
 * cookie - a missing/expired/forged token is simply "not logged in".
 *
 * This is async (jose verification is async), so callers MUST await it:
 *   const user = await getSession(request);
 */
export async function getSession(request) {
  const token = readCookie(request, COOKIE_NAME);
  if (!token) return null;

  try {
    const { payload } = await jwtVerify(token, getSecretKey());

    const profileId = Number(payload.profileId ?? payload.sub);
    const branchId = Number(payload.branchId);
    const role = payload.role;

    // A token missing any of these is unusable - treat it as no session.
    if (!profileId || !branchId || !VALID_ROLES.includes(role)) return null;

    return { profileId, role, branchId };
  } catch (err) {
    // Expired, tampered, or signed with a different secret.
    console.warn("[auth] rejected session cookie:", err.message);
    return null;
  }
}

// Alias kept for the Task 2 prompt's naming. Feature 13 must keep this line.
export const getSessionUser = getSession;

/**
 * Gate a route to specific roles. Throws AuthError - the route's catch block
 * turns it into { ok:false, error } with err.status.
 *   const user = await getSession(request);
 *   requireRole(user, ["admin", "teacher"]);
 */
export function requireRole(user, roles) {
  if (!user) throw new AuthError("Not signed in", 401);

  const allowed = Array.isArray(roles) ? roles : [roles];
  if (!allowed.includes(user.role)) {
    throw new AuthError("You do not have access to this resource", 403);
  }
  return user;
}

// =====================================================================
// FEATURE 13 ADDITIONS - session creation, lifetimes, reset tokens.
// Everything above this line came from 01-P0 and was left untouched.
// See context/13-0-decisions.md for the reasoning behind every number.
// =====================================================================

/**
 * How long a login lasts, per role. Sliding: it renews while you keep using
 * the app, so a parent who opens the app once a month never gets logged out.
 * Admin is shorter on purpose - it is the account that can move money.
 */
export const SESSION_DAYS = {
  admin: 30,
  teacher: 100,
  parent: 100,
  bus: 100,
};

/** Re-issue the cookie only after this much of the life has been used.
 *  Without this we would re-sign a JWT on literally every request. */
export const REFRESH_AFTER_DAYS = 10;

/** Admins must change their password this often. Other roles never expire. */
export const ADMIN_PASSWORD_MAX_AGE_DAYS = 30;

/** Short-lived token proving "you just passed an OTP", used by
 *  /api/auth/reset-password in task 9. Not a login. */
export const RESET_COOKIE = "reset";
export const RESET_TOKEN_MINUTES = 10;

const DAY_SECONDS = 60 * 60 * 24;

export function sessionDaysForRole(role) {
  return SESSION_DAYS[role] ?? 100;
}

/**
 * Mint a signed session JWT.
 * The epoch is the whole point: profiles.session_epoch is bumped on every
 * password change, and a token whose epoch is behind the database is refused.
 */
export async function createSessionToken({ profileId, role, branchId, epoch }) {
  const days = sessionDaysForRole(role);

  return await new SignJWT({
    profileId: Number(profileId),
    role,
    branchId: Number(branchId),
    epoch: Number(epoch ?? 0),
  })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(String(profileId))
    .setIssuedAt()
    .setExpirationTime(`${days}d`)
    .sign(getSecretKey());
}

/**
 * Cookie options. httpOnly means JavaScript cannot read it, which is why we
 * never keep tokens in localStorage - one XSS bug there hands over every
 * account in the school.
 */
export function sessionCookieOptions(role) {
  return {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: sessionDaysForRole(role) * DAY_SECONDS,
  };
}

/** Options that delete the cookie (maxAge 0). */
export function clearedSessionCookieOptions() {
  return {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: 0,
  };
}

/**
 * Should we hand out a fresh cookie on this request?
 * True once REFRESH_AFTER_DAYS of the lifetime has been used.
 */
export function shouldRefreshSession(session) {
  if (!session?.issuedAt) return false;
  const ageDays = (Date.now() / 1000 - session.issuedAt) / DAY_SECONDS;
  return ageDays >= REFRESH_AFTER_DAYS;
}

/**
 * Admin-only password rotation. Non-admin passwords never expire.
 * A NULL password_changed_at means "unknown" and is treated as expired.
 */
export function isPasswordExpired(role, passwordChangedAt) {
  if (role !== "admin") return false;
  if (!passwordChangedAt) return true;

  const changed = new Date(passwordChangedAt).getTime();
  if (Number.isNaN(changed)) return true;

  const ageDays = (Date.now() - changed) / (DAY_SECONDS * 1000);
  return ageDays >= ADMIN_PASSWORD_MAX_AGE_DAYS;
}

/**
 * Proof-of-OTP token. Deliberately NOT a session: it carries purpose:'reset'
 * so it can never be mistaken for a login, and it dies in 10 minutes.
 */
export async function createResetToken(profileId) {
  return await new SignJWT({ profileId: Number(profileId), purpose: "reset" })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(String(profileId))
    .setIssuedAt()
    .setExpirationTime(`${RESET_TOKEN_MINUTES}m`)
    .sign(getSecretKey());
}

/** Returns profileId, or null if the token is missing/expired/not a reset. */
export async function verifyResetToken(token) {
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, getSecretKey());
    if (payload.purpose !== "reset") return null;
    const profileId = Number(payload.profileId ?? payload.sub);
    return profileId || null;
  } catch {
    return null;
  }
}

export function resetCookieOptions() {
  return {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: RESET_TOKEN_MINUTES * 60,
  };
}

/** Read any cookie off a Request. Exported so routes can reuse the parser. */
export function getCookieValue(request, name) {
  return readCookie(request, name);
}
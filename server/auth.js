// Sign-in, roles and API keys.
//
// Accounts live in the state (state.users), with scrypt password hashes. People sign in with a
// username and password and get a session token (12 hours, signed with state.auth.secret or
// STABYL_SESSION_SECRET); a temporary password, set when an admin creates the account or resets
// it, must be changed at the next sign-in. The technical user has no password: it calls the API
// with a key (stb_tech_…), shown once when an admin creates it; only its SHA-256 is stored.
//
// Roles:
//   maker      stages journals and does the day-to-day work (clients, statements, matching)
//   checker    what a maker does, and approves, rejects and posts others' journals
//   admin      users and settings (rates, charges, BC and control settings, admin actions)
//   technical  everything a maker, checker and admin may do except manage users, and it may
//              approve its own journals and post them straight to Business Central (direct: true)
import crypto from "node:crypto";
import * as store from "./store.js";

export const ROLES = {
  maker: { label: "Maker", perms: ["read", "make"] },
  checker: { label: "Checker", perms: ["read", "make", "check"] },
  admin: { label: "Admin", perms: ["read", "settings", "users"] },
  technical: { label: "Technical (API)", perms: ["read", "make", "check", "settings", "direct"] },
};
const PERM_LABEL = {
  make: "stage or change entries",
  check: "approve, reject or post journals",
  settings: "change settings",
  users: "manage users",
  direct: "post straight to Business Central",
};

export class AuthError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.extra = code ? { reason: code } : undefined;
  }
}

const SESSION_HOURS = 12;
const MIN_PASSWORD = 10;
const LOCK_AFTER = 5; // failed sign-ins in a row
const LOCK_MINUTES = 15;

const b64url = (buf) => Buffer.from(buf).toString("base64url");
const now = () => new Date().toISOString();
const S = () => store.get();
const users = () => (S().users ||= []);

// ── passwords ──
function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$16384$${b64url(salt)}$${b64url(hash)}`;
}
function checkPassword(pw, stored) {
  const [kind, n, salt, hash] = String(stored || "").split("$");
  if (kind !== "scrypt" || !salt || !hash) return false;
  const want = Buffer.from(hash, "base64url");
  const got = crypto.scryptSync(String(pw), Buffer.from(salt, "base64url"), want.length, { N: Number(n), r: 8, p: 1 });
  return crypto.timingSafeEqual(got, want);
}
// A temporary password: 16 characters, easy to read out (no 0/O, 1/l/I)
function temporaryPassword() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";
  const bytes = crypto.randomBytes(16);
  const s = [...bytes].map((b) => chars[b % chars.length]).join("");
  return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8, 12)}-${s.slice(12)}`;
}
function passwordProblem(pw, user) {
  if (typeof pw !== "string" || pw.length < MIN_PASSWORD) return `The password needs at least ${MIN_PASSWORD} characters`;
  if (pw.toLowerCase().includes(String(user.id).toLowerCase())) return "The password can't contain the username";
  return null;
}

// ── API keys ──
const keyHash = (key) => crypto.createHash("sha256").update(String(key)).digest("hex");
function newApiKey(user) {
  const key = `stb_tech_${b64url(crypto.randomBytes(32))}`;
  user.api_key = { hash: keyHash(key), prefix: key.slice(0, 13), created_at: now() };
  return key;
}

// ── sessions ──
function secret() {
  const fromEnv = (process.env.STABYL_SESSION_SECRET || "").trim();
  if (fromEnv) return fromEnv;
  const s = S();
  if (!s.auth?.secret) {
    s.auth = { ...(s.auth || {}), secret: b64url(crypto.randomBytes(32)) };
    store.save();
  }
  return s.auth.secret;
}
const sign = (data) => b64url(crypto.createHmac("sha256", secret()).update(data).digest());
function issueSession(user) {
  const exp = Date.now() + SESSION_HOURS * 3600 * 1000;
  const body = b64url(JSON.stringify({ sub: user.id, pv: user.pv || 0, exp }));
  return { token: `sess_${body}.${sign(body)}`, expires_at: new Date(exp).toISOString() };
}
function readSession(token) {
  const [body, sig] = token.slice(5).split(".");
  if (!body || !sig) return null;
  const want = Buffer.from(sign(body));
  const got = Buffer.from(sig);
  if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return null;
  let claims;
  try {
    claims = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!claims?.sub || !(claims.exp > Date.now())) return null;
  const user = users().find((u) => u.id === claims.sub);
  // A password change, reset or deactivation ends the sessions issued before it
  if (!user || !user.active || (user.pv || 0) !== claims.pv) return null;
  return user;
}

// Who is calling: { user, via: "session" | "key" }, or null
export function authenticate(header) {
  const token = String(header || "").replace(/^Bearer\s+/i, "").trim();
  if (!token) return null;
  if (token.startsWith("sess_")) {
    const user = readSession(token);
    return user ? { user, via: "session" } : null;
  }
  if (token.startsWith("stb_tech_")) {
    const h = keyHash(token);
    const user = users().find((u) => u.active && u.api_key?.hash && crypto.timingSafeEqual(Buffer.from(u.api_key.hash), Buffer.from(h)));
    return user ? { user, via: "key" } : null;
  }
  return null;
}

export const can = (user, perm) => !!ROLES[user?.role]?.perms.includes(perm);
export function requirePerm(user, perm) {
  if (!can(user, perm)) throw new AuthError(403, `${ROLES[user.role]?.label || user.role} users can't ${PERM_LABEL[perm] || perm}`, "forbidden");
}

export const publicUser = (u) => ({
  id: u.id,
  full_name: u.full_name,
  email: u.email || null,
  role: u.role,
  role_label: ROLES[u.role]?.label || u.role,
  perms: ROLES[u.role]?.perms || [],
  active: u.active,
  must_change_password: !!u.must_change,
  api_key_prefix: u.api_key?.prefix || null,
  api_key_created_at: u.api_key?.created_at || null,
  created_at: u.created_at,
  created_by: u.created_by || null,
  last_login_at: u.last_login_at || null,
});

// ── first start: the console's existing users, an admin and the technical user ──
// Each person gets a temporary password, printed once to the server log (locally the terminal;
// on Vercel the function's runtime logs). The technical user gets its key from the Users page.
const INITIAL_USERS = [
  { id: "admin", full_name: "Console admin", role: "admin" },
  { id: "tunde.bakare", full_name: "Tunde Bakare", role: "checker", email: null },
  { id: "ada.okonkwo", full_name: "Ada Okonkwo", role: "maker", email: null },
  { id: "stabyl-platform", full_name: "Stabyl platform (technical user)", role: "technical" },
];
export function ensureUsers() {
  const s = S();
  if (s.users?.length) return null;
  const issued = [];
  s.users = INITIAL_USERS.map((u) => {
    const user = { ...u, active: true, pv: 0, created_at: now(), created_by: "system" };
    if (u.role !== "technical") {
      const pw = temporaryPassword();
      user.password = hashPassword(pw);
      user.must_change = true;
      issued.push(`${u.id}: ${pw}`);
    }
    return user;
  });
  secret();
  store.save();
  console.log(`Sign-in set up. Temporary passwords (each must be changed at first sign-in):\n  ${issued.join("\n  ")}\nThe technical user (stabyl-platform) gets its API key from Users, signed in as admin.`);
  return issued;
}

// ── sign-in ──
export function login({ username, password } = {}) {
  const id = String(username || "").trim().toLowerCase();
  const user = users().find((u) => u.id === id || (u.email && u.email.toLowerCase() === id));
  const fail = () => new AuthError(401, "Wrong username or password", "bad_credentials");
  if (!user || !user.active || !user.password) {
    // Spend the same time as a real check, so a wrong username isn't told apart
    checkPassword(String(password || ""), "scrypt$16384$AAAAAAAAAAAAAAAAAAAAAA$" + "A".repeat(86));
    throw fail();
  }
  if (user.locked_until && Date.parse(user.locked_until) > Date.now()) {
    throw new AuthError(429, `Too many failed sign-ins: try again after ${new Date(user.locked_until).toISOString().slice(11, 16)} UTC, or ask an admin to reset the password`, "locked");
  }
  if (!checkPassword(String(password || ""), user.password)) {
    user.failed = (user.failed || 0) + 1;
    if (user.failed >= LOCK_AFTER) {
      user.locked_until = new Date(Date.now() + LOCK_MINUTES * 60000).toISOString();
      user.failed = 0;
    }
    store.save();
    throw fail();
  }
  user.failed = 0;
  delete user.locked_until;
  user.last_login_at = now();
  store.save();
  return { ...issueSession(user), user: publicUser(user) };
}

export function changePassword(user, { current_password, new_password } = {}) {
  if (!checkPassword(String(current_password || ""), user.password)) throw new AuthError(400, "The current password is wrong", "bad_credentials");
  const problem = passwordProblem(new_password, user);
  if (problem) throw new AuthError(400, problem, "weak_password");
  if (checkPassword(new_password, user.password)) throw new AuthError(400, "Choose a password different from the current one", "weak_password");
  user.password = hashPassword(new_password);
  user.must_change = false;
  user.pv = (user.pv || 0) + 1;
  user.password_changed_at = now();
  store.save();
  return { ...issueSession(user), user: publicUser(user) };
}

// ── user management (admin) ──
const findUser = (id) => {
  const u = users().find((x) => x.id === id);
  if (!u) throw new AuthError(404, `No user ${id}`);
  return u;
};
const activeAdmins = () => users().filter((u) => u.active && u.role === "admin");
export const listUsers = () => users().map(publicUser);

export function createUser(body = {}, by) {
  const id = String(body.id || "").trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]{1,39}$/.test(id)) throw new AuthError(400, "The username needs 2–40 characters: letters, digits, dot, dash or underscore");
  if (users().some((u) => u.id === id)) throw new AuthError(409, `There is already a user ${id}`);
  if (!ROLES[body.role]) throw new AuthError(400, `role must be one of ${Object.keys(ROLES).join(", ")}`);
  const full_name = String(body.full_name || "").trim();
  if (!full_name) throw new AuthError(400, "full_name is required");
  const email = body.email ? String(body.email).trim().toLowerCase() : null;
  if (email && users().some((u) => u.email === email)) throw new AuthError(409, `${email} is already used by another user`);
  const user = { id, full_name, email, role: body.role, active: true, pv: 0, created_at: now(), created_by: by };
  const out = {};
  if (body.role === "technical") out.api_key = newApiKey(user);
  else {
    out.temporary_password = temporaryPassword();
    user.password = hashPassword(out.temporary_password);
    user.must_change = true;
  }
  users().push(user);
  store.save();
  return { user: publicUser(user), ...out };
}

export function updateUser(id, body = {}, by) {
  const u = findUser(id);
  const next = { ...u };
  if (body.full_name !== undefined) next.full_name = String(body.full_name).trim() || u.full_name;
  if (body.email !== undefined) {
    next.email = body.email ? String(body.email).trim().toLowerCase() : null;
    if (next.email && users().some((x) => x.id !== id && x.email === next.email)) throw new AuthError(409, `${next.email} is already used by another user`);
  }
  if (body.role !== undefined) {
    if (!ROLES[body.role]) throw new AuthError(400, `role must be one of ${Object.keys(ROLES).join(", ")}`);
    if ((body.role === "technical") !== (u.role === "technical")) throw new AuthError(400, "A technical user signs in with an API key and a person with a password: create a new user instead");
    next.role = body.role;
  }
  if (body.active !== undefined) next.active = !!body.active;
  if (id === by && (next.role !== u.role || !next.active)) throw new AuthError(400, "You can't change your own role or deactivate yourself");
  if (u.role === "admin" && u.active && (next.role !== "admin" || !next.active) && activeAdmins().length <= 1) throw new AuthError(400, "Keep at least one active admin");
  if (next.active !== u.active || next.role !== u.role) next.pv = (u.pv || 0) + 1; // ends their sessions
  Object.assign(u, next, { updated_at: now(), updated_by: by });
  store.save();
  return publicUser(u);
}

export function resetPassword(id, by) {
  const u = findUser(id);
  if (u.role === "technical") throw new AuthError(400, "The technical user has no password: issue a new API key instead");
  const pw = temporaryPassword();
  Object.assign(u, { password: hashPassword(pw), must_change: true, pv: (u.pv || 0) + 1, failed: 0, updated_at: now(), updated_by: by });
  delete u.locked_until;
  store.save();
  return { user: publicUser(u), temporary_password: pw };
}

export function issueApiKey(id, by) {
  const u = findUser(id);
  if (u.role !== "technical") throw new AuthError(400, "Only a technical user has an API key");
  const api_key = newApiKey(u);
  Object.assign(u, { updated_at: now(), updated_by: by });
  store.save();
  return { user: publicUser(u), api_key };
}

// For the CLI (server/users-cli.js): a new temporary password, or the first users if none exist
export const cli = { ensureUsers, resetPassword, listUsers };

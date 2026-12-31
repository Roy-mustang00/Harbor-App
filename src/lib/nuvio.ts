import { safeFetch as fetch } from "@/lib/safe-fetch";
import { setItemWithRecovery } from "./storage-recovery";

// Nuvio account addon sync, alongside (not instead of) Stremio. Nuvio stores
// only the addon URL, so oversized addons Stremio refuses (AIOMetadata) sync
// fine here. The API is a Supabase project; the publishable key below is the
// public client key from Nuvio's own docs, safe to ship. User calls add the
// signed-in user's access token. Tokens and passwords are never logged.

const NUVIO_API = "https://api.nuvio.tv";
const NUVIO_PUBLISHABLE_KEY = "sb_publishable_1Clq8rlTVACkdcZuqr6_AD__xUUC_EN";
const PROFILE_ID = 1;

export type NuvioSession = { access: string; refresh: string; email: string };

export type NuvioAddonRow = {
  url: string;
  name: string;
  enabled: boolean;
  sort_order: number;
};

const SESSION_KEY_PREFIX = "harbor.nuvio.";

// Same per-profile storage pattern as the Stremio session (harbor.auth.<id>).
function sessionKey(): string {
  try {
    const raw = localStorage.getItem("harbor.profiles.v1");
    const state = raw ? (JSON.parse(raw) as { activeId?: string | null }) : null;
    return SESSION_KEY_PREFIX + (state?.activeId ?? "default");
  } catch {
    return SESSION_KEY_PREFIX + "default";
  }
}

export function readNuvioSession(): NuvioSession | null {
  try {
    const raw = localStorage.getItem(sessionKey());
    if (!raw) return null;
    const parsed = JSON.parse(raw) as NuvioSession;
    if (!parsed?.access || !parsed?.refresh) return null;
    return parsed;
  } catch {
    return null;
  }
}

function writeNuvioSession(session: NuvioSession | null): void {
  try {
    if (session) setItemWithRecovery(sessionKey(), JSON.stringify(session));
    else localStorage.removeItem(sessionKey());
  } catch {
    return;
  }
}

export function nuvioConnected(): boolean {
  return readNuvioSession() != null;
}

/** Identity of the signed-in account on the active Marsa profile, for binding sync state. */
export function nuvioIdentity(): string | null {
  const session = readNuvioSession();
  if (!session) return null;
  return `${sessionKey()}|${session.email.trim().toLowerCase()}`;
}

// 429 cooldown: after a rate limit, no auth/sync request leaves the app until
// it expires — retrying early only extends the server-side limit (Roy hit a
// 600s limit that every attempt kept resetting). Persisted per profile.
const COOLDOWN_KEY_PREFIX = "harbor.nuvio.cooldown.";
let reloginNeeded = false;

function cooldownUntil(): number {
  try {
    return Number(localStorage.getItem(COOLDOWN_KEY_PREFIX + sessionKey()) || 0);
  } catch {
    return 0;
  }
}

function startCooldown(seconds: number | null): void {
  const wait = Math.min(Math.max(seconds ?? 120, 30), 3600);
  try {
    localStorage.setItem(COOLDOWN_KEY_PREFIX + sessionKey(), String(Date.now() + wait * 1000));
  } catch {
    /* noop */
  }
}

/** Minutes left in the 429 cooldown, or null when requests may go out again. */
export function nuvioCooldownMinutes(): number | null {
  const left = cooldownUntil() - Date.now();
  return left > 0 ? Math.max(1, Math.ceil(left / 60_000)) : null;
}

/** Why auth is blocked, so the UI can say the real reason instead of "sync failed". */
export function nuvioAuthProblem(): "rate-limit" | "relogin" | null {
  if (nuvioCooldownMinutes() != null) return "rate-limit";
  return reloginNeeded ? "relogin" : null;
}

function baseHeaders(): Record<string, string> {
  return { apikey: NUVIO_PUBLISHABLE_KEY, "Content-Type": "application/json" };
}

type TokenResponse = {
  access_token?: string;
  refresh_token?: string;
  user?: { email?: string };
  error_description?: string;
  error_code?: string;
  msg?: string;
};

export type NuvioSignInErrorKind = "credentials" | "rate-limit" | "key" | "network" | "unknown";

/** Sign-in failure with the real cause, so the UI never blames the password for a 429. */
export class NuvioSignInError extends Error {
  kind: NuvioSignInErrorKind;
  /** Minutes to wait before retrying (rate limit only). */
  waitMinutes: number | null;
  constructor(kind: NuvioSignInErrorKind, waitMinutes: number | null = null) {
    super(kind);
    this.kind = kind;
    this.waitMinutes = waitMinutes;
  }
}

type TokenResult = { json: TokenResponse | null; status: number; retryAfterSeconds: number | null };

async function tokenRequestDetailed(body: object): Promise<TokenResult> {
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 15_000);
    const res = await fetch(`${NUVIO_API}/auth/v1/token?grant_type=${"refresh_token" in body ? "refresh_token" : "password"}`, {
      method: "POST",
      headers: baseHeaders(),
      body: JSON.stringify(body),
      signal: ac.signal,
    }).finally(() => clearTimeout(timer));
    const json = (await res.json().catch(() => null)) as TokenResponse | null;
    const header = Number(res.headers.get("retry-after"));
    const inBody = Number((json?.msg ?? json?.error_description ?? "").match(/(\d+)\s*(?:s\b|seconds?)/i)?.[1]);
    const retryAfterSeconds =
      Number.isFinite(header) && header > 0 ? header : Number.isFinite(inBody) && inBody > 0 ? inBody : null;
    return { json, status: res.status, retryAfterSeconds };
  } catch {
    return { json: null, status: 0, retryAfterSeconds: null };
  }
}

/** Throws NuvioSignInError with the real cause. Never auto-retries a 429. */
export async function nuvioSignIn(email: string, password: string): Promise<NuvioSession> {
  const cooling = nuvioCooldownMinutes();
  if (cooling != null) throw new NuvioSignInError("rate-limit", cooling);
  const cleanEmail = email.trim().toLowerCase();
  const { json, status, retryAfterSeconds } = await tokenRequestDetailed({ email: cleanEmail, password });
  if (!json?.access_token || !json?.refresh_token) {
    if (status === 429) {
      startCooldown(retryAfterSeconds);
      throw new NuvioSignInError(
        "rate-limit",
        retryAfterSeconds ? Math.max(1, Math.ceil(retryAfterSeconds / 60)) : null,
      );
    }
    if (status === 400) throw new NuvioSignInError("credentials");
    if (status === 401 || status === 403) throw new NuvioSignInError("key");
    if (status === 0) throw new NuvioSignInError("network");
    throw new NuvioSignInError("unknown");
  }
  const session: NuvioSession = {
    access: json.access_token,
    refresh: json.refresh_token,
    email: json.user?.email ?? cleanEmail,
  };
  reloginNeeded = false;
  writeNuvioSession(session);
  return session;
}

export function nuvioSignOut(): void {
  reloginNeeded = false;
  writeNuvioSession(null);
}

// Device-link sign-in (the flow Nuvio's own TV/mobile apps use): Marsa shows
// a short code, the user approves it at nuvio.tv/link while signed in there,
// Marsa polls and exchanges the approval for a session. No password typed
// here, so the password endpoint's rate limit never applies.
export type NuvioDeviceLogin = {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string;
  expiresAt: string;
  pollIntervalSeconds: number;
  nonce: string;
};

function deviceNonce(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  let binary = "";
  bytes.forEach((b) => {
    binary += String.fromCharCode(b);
  });
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function rpcFirstRow(path: string, body: object): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetch(`${NUVIO_API}${path}`, {
      method: "POST",
      headers: baseHeaders(),
      body: JSON.stringify(body),
    });
    if (!res.ok) return null;
    const json = (await res.json().catch(() => null)) as unknown;
    const row = Array.isArray(json) ? json[0] : json;
    return row && typeof row === "object" ? (row as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Starts a device-link session. Null on any failure; never auto-retries. */
export async function nuvioStartDeviceLogin(): Promise<NuvioDeviceLogin | null> {
  const nonce = deviceNonce();
  const row = await rpcFirstRow("/rest/v1/rpc/start_device_login_session", {
    p_device_nonce: nonce,
    p_redirect_base_url: "https://nuvio.tv/link",
    p_device_type: "mobile",
    p_device_name: "Marsa",
  });
  if (!row || typeof row.device_code !== "string" || typeof row.user_code !== "string") return null;
  return {
    deviceCode: row.device_code,
    userCode: row.user_code,
    verificationUri: typeof row.verification_uri === "string" ? row.verification_uri : "https://nuvio.tv/link",
    verificationUriComplete:
      typeof row.verification_uri_complete === "string"
        ? row.verification_uri_complete
        : `https://nuvio.tv/link?code=${row.user_code}`,
    expiresAt: typeof row.expires_at === "string" ? row.expires_at : "",
    pollIntervalSeconds: typeof row.poll_interval_seconds === "number" ? row.poll_interval_seconds : 3,
    nonce,
  };
}

export type NuvioDeviceLoginStatus = "pending" | "approved" | "expired" | "used" | "cancelled" | "error";

/** One poll. "error" means the check itself failed (network/server). */
export async function nuvioPollDeviceLogin(login: NuvioDeviceLogin): Promise<NuvioDeviceLoginStatus> {
  const row = await rpcFirstRow("/rest/v1/rpc/poll_tv_login_session", {
    p_code: login.deviceCode,
    p_device_nonce: login.nonce,
  });
  const status = typeof row?.status === "string" ? row.status.toLowerCase() : "";
  if (status === "pending" || status === "approved" || status === "expired" || status === "used" || status === "cancelled") {
    return status;
  }
  return "error";
}

/** Exchanges an approved device-link session for a stored Nuvio session. */
export async function nuvioExchangeDeviceLogin(login: NuvioDeviceLogin): Promise<NuvioSession | null> {
  try {
    const res = await fetch(`${NUVIO_API}/functions/v1/tv-logins-exchange`, {
      method: "POST",
      headers: baseHeaders(),
      body: JSON.stringify({ code: login.deviceCode, device_nonce: login.nonce }),
    });
    if (!res.ok) return null;
    const json = (await res.json().catch(() => null)) as TokenResponse | null;
    if (!json?.access_token || !json?.refresh_token) return null;
    let email = json.user?.email ?? "";
    if (!email) {
      // Exchange returns tokens only; ask who they belong to for display.
      const me = await fetch(`${NUVIO_API}/auth/v1/user`, {
        headers: { ...baseHeaders(), Authorization: `Bearer ${json.access_token}` },
      }).catch(() => null);
      const meJson = me?.ok ? ((await me.json().catch(() => null)) as { email?: string } | null) : null;
      email = meJson?.email ?? "Nuvio";
    }
    const session: NuvioSession = { access: json.access_token, refresh: json.refresh_token, email };
    reloginNeeded = false;
    writeNuvioSession(session);
    return session;
  } catch {
    return null;
  }
}

// Single-flight: refresh tokens rotate (one use each), so two parallel 401s
// must share one refresh — the second caller reusing the old token would
// fail and look like a dead session.
let refreshInFlight: Promise<NuvioSession | null> | null = null;

function refreshSession(session: NuvioSession): Promise<NuvioSession | null> {
  refreshInFlight ??= doRefreshSession(session).finally(() => {
    refreshInFlight = null;
  });
  return refreshInFlight;
}

async function doRefreshSession(session: NuvioSession): Promise<NuvioSession | null> {
  const { json, status, retryAfterSeconds } = await tokenRequestDetailed({
    refresh_token: session.refresh,
  });
  if (status === 429) {
    startCooldown(retryAfterSeconds);
    return null;
  }
  if (!json?.access_token || !json?.refresh_token) {
    // A refused refresh (400/401/403) means the session is dead: say so
    // instead of a generic sync failure. Network errors keep the session.
    if (status === 400 || status === 401 || status === 403) reloginNeeded = true;
    return null;
  }
  const next: NuvioSession = {
    access: json.access_token,
    refresh: json.refresh_token,
    email: json.user?.email ?? session.email,
  };
  reloginNeeded = false;
  // Only store if the account didn't change while refreshing.
  if (readNuvioSession()?.email === session.email) writeNuvioSession(next);
  return next;
}

/**
 * Authenticated request; on 401 refreshes the session once and retries.
 * Returns null on any failure (callers treat null as "do not write").
 */
async function authedFetch(path: string, init: RequestInit = {}): Promise<Response | null> {
  const session = readNuvioSession();
  if (!session) return null;
  // In a 429 cooldown nothing goes out: hitting auth again extends the limit.
  if (nuvioCooldownMinutes() != null) return null;
  const attempt = (s: NuvioSession) =>
    fetch(`${NUVIO_API}${path}`, {
      ...init,
      headers: {
        ...baseHeaders(),
        Authorization: `Bearer ${s.access}`,
        ...(init.headers as Record<string, string> | undefined),
      },
    }).catch(() => null);
  let res = await attempt(session);
  if (res?.status === 429) {
    const header = Number(res.headers.get("retry-after"));
    startCooldown(Number.isFinite(header) && header > 0 ? header : null);
    return null;
  }
  if (res?.status === 401) {
    const fresh = await refreshSession(session);
    if (!fresh) return null;
    res = await attempt(fresh);
  }
  return res;
}

/**
 * Strict read: null on any failure (network, auth, bad shape) so a failed
 * pull can never turn into a push that wipes the account's addon list.
 */
export async function nuvioPullAddons(): Promise<NuvioAddonRow[] | null> {
  const res = await authedFetch(
    `/rest/v1/addons?select=*&profile_id=eq.${PROFILE_ID}&order=sort_order`,
  );
  if (!res || !res.ok) return null;
  const json = (await res.json().catch(() => null)) as unknown;
  if (!Array.isArray(json)) return null;
  const rows: NuvioAddonRow[] = [];
  for (const raw of json as Array<Record<string, unknown>>) {
    if (typeof raw?.url !== "string" || !raw.url) continue;
    rows.push({
      url: raw.url,
      name: typeof raw.name === "string" ? raw.name : "",
      enabled: raw.enabled !== false,
      sort_order: typeof raw.sort_order === "number" ? raw.sort_order : rows.length,
    });
  }
  return rows;
}

/**
 * Full replace: rows omitted from [rows] are deleted on the account. Only
 * call with a list merged from a successful pull (see syncNuvioAddons).
 */
export async function nuvioPushAddons(rows: NuvioAddonRow[]): Promise<boolean> {
  const res = await authedFetch("/rest/v1/rpc/sync_push_addons", {
    method: "POST",
    body: JSON.stringify({
      p_profile_id: PROFILE_ID,
      p_addons: rows.map((r, i) => ({
        url: r.url,
        name: r.name,
        enabled: r.enabled,
        sort_order: i,
      })),
    }),
  });
  return res != null && res.ok;
}

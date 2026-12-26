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
    const res = await fetch(`${NUVIO_API}/auth/v1/token?grant_type=${"refresh_token" in body ? "refresh_token" : "password"}`, {
      method: "POST",
      headers: baseHeaders(),
      body: JSON.stringify(body),
    });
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

async function tokenRequest(body: object): Promise<TokenResponse | null> {
  const { json, status } = await tokenRequestDetailed(body);
  if (status < 200 || status >= 300 || !json?.access_token || !json?.refresh_token) return null;
  return json;
}

/** Throws NuvioSignInError with the real cause. Never auto-retries a 429. */
export async function nuvioSignIn(email: string, password: string): Promise<NuvioSession> {
  const cleanEmail = email.trim().toLowerCase();
  const { json, status, retryAfterSeconds } = await tokenRequestDetailed({ email: cleanEmail, password });
  if (!json?.access_token || !json?.refresh_token) {
    if (status === 429) {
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
  writeNuvioSession(session);
  return session;
}

export function nuvioSignOut(): void {
  writeNuvioSession(null);
}

async function refreshSession(session: NuvioSession): Promise<NuvioSession | null> {
  const json = await tokenRequest({ refresh_token: session.refresh });
  if (!json?.access_token || !json?.refresh_token) return null;
  const next: NuvioSession = {
    access: json.access_token,
    refresh: json.refresh_token,
    email: json.user?.email ?? session.email,
  };
  writeNuvioSession(next);
  return next;
}

/**
 * Authenticated request; on 401 refreshes the session once and retries.
 * Returns null on any failure (callers treat null as "do not write").
 */
async function authedFetch(path: string, init: RequestInit = {}): Promise<Response | null> {
  const session = readNuvioSession();
  if (!session) return null;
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

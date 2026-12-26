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
  msg?: string;
};

async function tokenRequest(body: object): Promise<TokenResponse | null> {
  try {
    const res = await fetch(`${NUVIO_API}/auth/v1/token?grant_type=${"refresh_token" in body ? "refresh_token" : "password"}`, {
      method: "POST",
      headers: baseHeaders(),
      body: JSON.stringify(body),
    });
    const json = (await res.json().catch(() => null)) as TokenResponse | null;
    if (!res.ok || !json?.access_token || !json?.refresh_token) return null;
    return json;
  } catch {
    return null;
  }
}

/** Throws with a plain message on bad credentials / network failure. */
export async function nuvioSignIn(email: string, password: string): Promise<NuvioSession> {
  const json = await tokenRequest({ email: email.trim(), password });
  if (!json?.access_token || !json?.refresh_token) {
    throw new Error("Nuvio sign-in failed. Check the email and password.");
  }
  const session: NuvioSession = {
    access: json.access_token,
    refresh: json.refresh_token,
    email: json.user?.email ?? email.trim(),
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

import { timedFetch } from "@/lib/safe-fetch";
import { readActiveStremioAuthKey } from "./auth";
import { getUserAddonsRaw, setUserAddons, setUserAddonsDetailed, type Addon } from "./addons";
import { applyOrderToItems } from "./addons-store/reorder";
import {
  nuvioAuthProblem,
  nuvioConnected,
  nuvioIdentity,
  nuvioPullAddons,
  nuvioPushAddons,
  type NuvioAddonRow,
} from "./nuvio";

const STORAGE_KEY = "harbor.installed-addons";
const SEEDED_KEY = "harbor.addons.seeded.v1";
const DISABLED_KEY = "harbor.addons.disabled";

const DEFAULT_ADDONS: Array<{ id: string; transportUrl: string }> = [];

export async function seedDefaultAddonsIfFirstRun(): Promise<void> {
  try {
    if (localStorage.getItem(SEEDED_KEY) === "1") return;
    if (loadInstalled().length > 0) {
      localStorage.setItem(SEEDED_KEY, "1");
      return;
    }
    for (const def of DEFAULT_ADDONS) {
      try {
        const manifest = await fetchManifestAt(def.transportUrl);
        const next = loadInstalled().filter((a) => a.transportUrl !== def.transportUrl);
        next.push({
          id: manifest.id || def.id,
          transportUrl: def.transportUrl,
          installedAt: Date.now(),
          manifest,
        });
        saveInstalled(next);
      } catch (e) {
        console.warn(`[addons] failed to seed ${def.id}`, e);
      }
    }
    localStorage.setItem(SEEDED_KEY, "1");
  } catch (e) {
    console.warn("[addons] seed default failed", e);
  }
}

function readAuthKey(): string | null {
  return readActiveStremioAuthKey();
}

/** Why an install stayed on this device instead of syncing to the Stremio account. */
export type AddonSyncError = "too-large" | "failed";

// Stremio's account API rejects an addon collection once one manifest grows past roughly
// 43-45 KB (AIOMetadata's is ~186 KB with 443 catalogs): the write fails and the addon used
// to stay local with no explanation. A manifest this big is the likely cause of a failed sync.
const STREMIO_MANIFEST_LIMIT_BYTES = 40_000;

function syncErrorFor(addon: Addon, serverMessage?: string | null): AddonSyncError {
  // Stremio's own words beat guessing from the manifest size.
  if (serverMessage && /max descriptor|too large|size/i.test(serverMessage)) return "too-large";
  try {
    return JSON.stringify(addon.manifest).length > STREMIO_MANIFEST_LIMIT_BYTES
      ? "too-large"
      : "failed";
  } catch {
    return "failed";
  }
}

async function pushToStremio(
  addon: Addon,
  mode: "install" | "uninstall",
): Promise<{ ok: boolean; syncError: AddonSyncError | null; syncErrorMessage: string | null }> {
  const authKey = readAuthKey();
  // Signed out: local-only is the expected state, not a sync failure.
  if (!authKey) return { ok: true, syncError: null, syncErrorMessage: null };
  const fail = { ok: false, syncError: syncErrorFor(addon), syncErrorMessage: null };
  try {
    // Strict read: a timeout, 5xx or 429 gives null and nothing is written. Building the new
    // list from a failed read (an empty list) used to replace the account's whole addon
    // collection with just this addon, or with nothing at all on uninstall.
    const current = await getUserAddonsRaw(authKey);
    if (!current) return fail;
    const filtered = current.filter((a) => a.transportUrl !== addon.transportUrl);
    const next = mode === "install" ? [...filtered, addon] : filtered;
    // Never shrink the collection by more than the addon being removed, and never write an
    // empty one (accounts always keep Stremio's protected base addons).
    if (next.length === 0 || next.length < current.length - 1) return fail;
    const { ok, error } = await setUserAddonsDetailed(authKey, next);
    return ok
      ? { ok: true, syncError: null, syncErrorMessage: null }
      : { ok: false, syncError: syncErrorFor(addon, error), syncErrorMessage: error };
  } catch {
    return fail;
  }
}

export type InstalledAddon = {
  id: string;
  transportUrl: string;
  installedAt: number;
  manifest?: Addon["manifest"];
};

const SLIM_MANIFEST_KEYS = [
  "id",
  "name",
  "version",
  "description",
  "logo",
  "background",
  "types",
  "idPrefixes",
  "resources",
  "catalogs",
  "behaviorHints",
] as const;

function slimManifest(manifest: Addon["manifest"] | undefined): Addon["manifest"] | undefined {
  if (!manifest) return undefined;
  const src = manifest as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of SLIM_MANIFEST_KEYS) {
    const v = src[k];
    if (v === undefined) continue;
    if (k === "description" && typeof v === "string") {
      out[k] = v.slice(0, 400);
      continue;
    }
    if (k === "logo" && typeof v === "string" && v.startsWith("data:")) {
      continue;
    }
    if (k === "background" && typeof v === "string" && v.startsWith("data:")) {
      continue;
    }
    if (k === "catalogs" && Array.isArray(v)) {
      out[k] = (v as Array<Record<string, unknown>>).map((c) => ({
        id: c.id,
        type: c.type,
        name: c.name,
        extra: Array.isArray(c.extra)
          ? (c.extra as Array<Record<string, unknown>>).map((e) => ({
              name: e.name,
              isRequired: e.isRequired,
            }))
          : undefined,
      }));
      continue;
    }
    out[k] = v;
  }
  return out as Addon["manifest"];
}

export function loadInstalled(): InstalledAddon[] {
  const raw = localStorage.getItem(STORAGE_KEY);
  if (!raw) return [];
  try {
    return JSON.parse(raw) as InstalledAddon[];
  } catch {
    return [];
  }
}

function saveInstalled(list: InstalledAddon[]) {
  const slim = list.map((a) => ({ ...a, manifest: slimManifest(a.manifest) }));
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(slim));
  } catch (e) {
    if (e instanceof DOMException && (e.name === "QuotaExceededError" || e.code === 22)) {
      const stripped = list.map((a) => ({
        id: a.id,
        transportUrl: a.transportUrl,
        installedAt: a.installedAt,
      }));
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(stripped));
      } catch (e2) {
        console.warn("[addons] localStorage still full after stripping manifests", e2);
      }
    } else {
      throw e;
    }
  }
}

export function reorderInstalled(urlSequence: string[]): void {
  const items = loadInstalled();
  if (items.length < 2) return;
  saveInstalled(applyOrderToItems(items, urlSequence));
  scheduleNuvioSync();
}

export function loadDisabledAddons(): Set<string> {
  try {
    const raw = localStorage.getItem(DISABLED_KEY);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((u): u is string => typeof u === "string"));
  } catch {
    return new Set();
  }
}

function saveDisabledAddons(set: Set<string>): void {
  try {
    localStorage.setItem(DISABLED_KEY, JSON.stringify([...set]));
  } catch (e) {
    console.warn("[addons] couldn't persist disabled addons", e);
  }
}

export function isAddonEnabled(transportUrl: string): boolean {
  return !loadDisabledAddons().has(transportUrl);
}

export function setAddonEnabled(transportUrl: string, enabled: boolean): void {
  const set = loadDisabledAddons();
  if (enabled) set.delete(transportUrl);
  else set.add(transportUrl);
  saveDisabledAddons(set);
  scheduleNuvioSync();
}

export function filterEnabled<T extends { transportUrl: string }>(items: T[]): T[] {
  const disabled = loadDisabledAddons();
  if (disabled.size === 0) return items;
  return items.filter((a) => !disabled.has(a.transportUrl));
}

export function isInstalled(id: string): boolean {
  return loadInstalled().some((a) => a.id === id);
}

export function transportUrlFor(id: string): string | null {
  return loadInstalled().find((a) => a.id === id)?.transportUrl ?? null;
}

function transportHost(url: string): string | null {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return null;
  }
}

export function findHostnameMatch(transportUrl: string): InstalledAddon | null {
  const host = transportHost(transportUrl);
  if (!host) return null;
  return loadInstalled().find((a) => transportHost(a.transportUrl) === host) ?? null;
}

export type AddonUrlParse =
  | { kind: "ok"; url: string }
  | { kind: "error"; message: string };

export function parseAddonUrl(input: string): AddonUrlParse {
  let raw = input.trim();
  if (!raw) return { kind: "error", message: "Paste a manifest URL or stremio:// link." };
  if (raw.startsWith("stremio://")) raw = "https://" + raw.slice("stremio://".length);
  raw = raw.replace(/\/#\/configure\/?$/, "");
  raw = raw.replace(/\/configure\/?$/, "");
  raw = raw.replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(raw)) {
    return { kind: "error", message: "URL must start with https:// or stremio://" };
  }
  if (!/manifest\.json(\?.*)?$/i.test(raw)) {
    raw = raw + "/manifest.json";
  }
  try {
    new URL(raw);
  } catch {
    return { kind: "error", message: "That doesn't look like a valid URL." };
  }
  return { kind: "ok", url: raw };
}

function validateManifest(m: unknown): { ok: true; manifest: Addon["manifest"] } | { ok: false; error: string } {
  if (!m || typeof m !== "object") return { ok: false, error: "Manifest is not a JSON object." };
  const obj = m as Record<string, unknown>;
  if (typeof obj.id !== "string" || obj.id.length === 0) return { ok: false, error: "Manifest is missing an `id`." };
  if (typeof obj.name !== "string" || obj.name.length === 0) return { ok: false, error: "Manifest is missing a `name`." };
  // The lists the app walks for every title must be lists: one bad manifest used to break
  // streams and catalogs for all addons.
  if (obj.resources !== undefined && !Array.isArray(obj.resources)) return { ok: false, error: "Manifest `resources` must be a list." };
  if (obj.types !== undefined && !Array.isArray(obj.types)) return { ok: false, error: "Manifest `types` must be a list." };
  if (obj.catalogs !== undefined && !Array.isArray(obj.catalogs)) return { ok: false, error: "Manifest `catalogs` must be a list." };
  if (obj.idPrefixes !== undefined && obj.idPrefixes !== null && !Array.isArray(obj.idPrefixes)) return { ok: false, error: "Manifest `idPrefixes` must be a list." };
  return { ok: true, manifest: obj as Addon["manifest"] };
}

export async function fetchManifestAt(transportUrl: string): Promise<Addon["manifest"]> {
  // A dead host must not hang an install or a sync: give up after 10s.
  const res = await timedFetch(transportUrl, { headers: { Accept: "application/json" } }, 10_000);
  if (!res.ok) throw new Error(`Manifest fetch failed (HTTP ${res.status}). Check the URL.`);
  let json: unknown;
  try {
    json = await res.json();
  } catch {
    throw new Error("Response wasn't valid JSON. The URL may not be a Stremio manifest.");
  }
  const v = validateManifest(json);
  if (!v.ok) throw new Error(v.error);
  return v.manifest;
}

// --- Nuvio addon sync -------------------------------------------------------
// Nuvio's push is a full replace (omitted rows are deleted), so every sync is
// pull-merge-push and a failed pull writes nothing. The last-synced URL set
// tells apart "removed here" (was synced, now gone locally -> delete there)
// from "added elsewhere" (on Nuvio, never synced here -> bring it in).
// Sync state is bound to the account + Marsa profile it belongs to: two
// profiles (or a sign-out/sign-in as someone else) must never read each
// other's last-synced set, or one account's list gets pushed over another's.
// The old unscoped keys are ignored on purpose: the first sync after this
// change is a union merge with no deletions.
const NUVIO_SYNCED_KEY = "harbor.nuvio.synced-urls";
const NUVIO_STATUS_KEY = "harbor.nuvio.last-sync";

function nuvioStateKey(base: string): string | null {
  const identity = nuvioIdentity();
  if (!identity) return null;
  let hash = 0;
  for (let i = 0; i < identity.length; i++) hash = (hash * 31 + identity.charCodeAt(i)) | 0;
  return `${base}.${(hash >>> 0).toString(36)}`;
}

export type NuvioSyncResult = { ok: boolean; added: number; error: string | null };

function loadNuvioSyncedUrls(): Set<string> {
  try {
    const key = nuvioStateKey(NUVIO_SYNCED_KEY);
    if (!key) return new Set();
    const parsed: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    return new Set(Array.isArray(parsed) ? parsed.filter((u): u is string => typeof u === "string") : []);
  } catch {
    return new Set();
  }
}

export function clearNuvioSyncState(): void {
  try {
    const synced = nuvioStateKey(NUVIO_SYNCED_KEY);
    const status = nuvioStateKey(NUVIO_STATUS_KEY);
    if (synced) localStorage.removeItem(synced);
    if (status) localStorage.removeItem(status);
    localStorage.removeItem(NUVIO_SYNCED_KEY);
    localStorage.removeItem(NUVIO_STATUS_KEY);
  } catch {
    /* noop */
  }
}

/** Last sync outcome, for the note under the Nuvio card in Settings. */
export function readNuvioSyncStatus(): { at: number; ok: boolean; error: string | null } | null {
  try {
    const key = nuvioStateKey(NUVIO_STATUS_KEY);
    const raw = key ? localStorage.getItem(key) : null;
    return raw ? (JSON.parse(raw) as { at: number; ok: boolean; error: string | null }) : null;
  } catch {
    return null;
  }
}

function recordNuvioSync(result: NuvioSyncResult): NuvioSyncResult {
  try {
    const key = nuvioStateKey(NUVIO_STATUS_KEY);
    if (key) {
      localStorage.setItem(
        key,
        JSON.stringify({ at: Date.now(), ok: result.ok, error: result.error }),
      );
    }
  } catch {
    /* noop */
  }
  return result;
}

let nuvioSyncInFlight: Promise<NuvioSyncResult> | null = null;

/**
 * Pull Nuvio's addons, merge with the local list by URL, push the full merged
 * list back. Addons only on Nuvio are installed locally (manifest fetched);
 * local-only addons are kept and pushed up. Never throws, never blocks a
 * local install: failures come back as { ok: false }.
 */
export function syncNuvioAddons(): Promise<NuvioSyncResult> {
  if (!nuvioConnected()) return Promise.resolve({ ok: false, added: 0, error: null });
  // Coalesce overlapping triggers (install + reorder in the same breath).
  nuvioSyncInFlight ??= doSyncNuvioAddons().finally(() => {
    nuvioSyncInFlight = null;
  });
  return nuvioSyncInFlight;
}

async function doSyncNuvioAddons(): Promise<NuvioSyncResult> {
  try {
    const identity = nuvioIdentity();
    if (!identity) return { ok: false, added: 0, error: null };
    const remote = await nuvioPullAddons();
    // Strict read: no pull, no push. A list built from a failed read would
    // replace the account's whole collection.
    if (!remote) {
      return recordNuvioSync({ ok: false, added: 0, error: nuvioAuthProblem() ?? "pull-failed" });
    }
    // Account or profile changed while pulling: this list is not theirs.
    if (nuvioIdentity() !== identity) {
      return { ok: false, added: 0, error: "account-changed" };
    }

    const syncedBefore = loadNuvioSyncedUrls();
    const local = loadInstalled();
    const localUrls = new Set(local.map((a) => a.transportUrl));
    const disabled = loadDisabledAddons();

    // Bring in addons that exist on Nuvio but not here (unless they were
    // synced before and removed locally — those stay deleted).
    let added = 0;
    const remoteOnly: NuvioAddonRow[] = [];
    // Rows whose manifest could not be fetched (host down for an hour): they
    // stay in the push AND stay out of the synced set, so the next sync
    // retries bringing them in instead of treating them as removed here and
    // deleting them from the account for good.
    const unresolved = new Set<string>();
    const toBringIn = remote.filter((row) => !localUrls.has(row.url) && !syncedBefore.has(row.url));
    // Parallel with per-manifest timeouts: two dead hosts used to stall the
    // first sync for minutes, one after the other.
    const fetched = await Promise.all(
      toBringIn.map(async (row) => {
        try {
          return { row, manifest: await fetchManifestAt(row.url) };
        } catch {
          return { row, manifest: null };
        }
      }),
    );
    for (const { row, manifest } of fetched) {
      remoteOnly.push(row);
      if (!manifest) {
        unresolved.add(row.url);
        continue;
      }
      local.push({ id: manifest.id, transportUrl: row.url, installedAt: Date.now(), manifest });
      localUrls.add(row.url);
      if (!row.enabled) disabled.add(row.url);
      else disabled.delete(row.url);
      added++;
    }
    if (added > 0) {
      saveInstalled(local);
      saveDisabledAddons(disabled);
      window.dispatchEvent(new CustomEvent("harbor:addons-changed", { detail: { installed: true } }));
    }

    const merged: NuvioAddonRow[] = local.map((a, i) => ({
      url: a.transportUrl,
      name: a.manifest?.name ?? "",
      enabled: !disabled.has(a.transportUrl),
      sort_order: i,
    }));
    for (const row of remoteOnly) {
      if (!localUrls.has(row.url)) merged.push({ ...row, sort_order: merged.length });
    }

    // Guard against a catastrophic shrink (e.g. local storage was wiped):
    // missing rows that were never synced from here are not deleted. Rows
    // that were synced before and are now gone locally were removed on
    // purpose, so those deletions go through.
    const mergedUrls = new Set(merged.map((r) => r.url));
    const unexplainedMissing = remote.filter(
      (r) => !mergedUrls.has(r.url) && !syncedBefore.has(r.url),
    );
    if (unexplainedMissing.length > 0) {
      return recordNuvioSync({ ok: false, added, error: "shrink-guard" });
    }
    // Never push an empty list over a non-empty account: a wiped/corrupt
    // local list with a surviving synced set would erase everything.
    if (merged.length === 0 && (remote.length > 0 || syncedBefore.size > 0)) {
      return recordNuvioSync({ ok: false, added, error: "shrink-guard" });
    }
    // Last check before the full-replace write: same account, same profile.
    if (nuvioIdentity() !== identity) {
      return { ok: false, added, error: "account-changed" };
    }

    const pushed = await nuvioPushAddons(merged);
    if (!pushed) {
      return recordNuvioSync({ ok: false, added, error: nuvioAuthProblem() ?? "push-failed" });
    }
    try {
      const key = nuvioStateKey(NUVIO_SYNCED_KEY);
      if (key && nuvioIdentity() === identity) {
        localStorage.setItem(
          key,
          JSON.stringify(merged.filter((r) => !unresolved.has(r.url)).map((r) => r.url)),
        );
      }
    } catch {
      /* noop */
    }
    return recordNuvioSync({ ok: true, added, error: null });
  } catch {
    return recordNuvioSync({ ok: false, added: 0, error: "failed" });
  }
}

let nuvioSyncTimer: ReturnType<typeof setTimeout> | null = null;

/** Debounced background sync after reorder / enable-disable. */
function scheduleNuvioSync(): void {
  if (!nuvioConnected()) return;
  if (nuvioSyncTimer) clearTimeout(nuvioSyncTimer);
  nuvioSyncTimer = setTimeout(() => {
    nuvioSyncTimer = null;
    void syncNuvioAddons();
  }, 800);
}

export type InstallResult = {
  addon: Addon;
  syncedToStremio: boolean;
  /** Set when signed in but the account write failed: the addon is kept on this device. */
  syncError: AddonSyncError | null;
  /** Stremio's own refusal message, when it gave one (shown instead of guessing). */
  syncErrorMessage: string | null;
  /** Nuvio sync outcome: null when no Nuvio account is connected. */
  nuvioSynced: boolean | null;
  replaced: boolean;
};

export async function installAddon(id: string, transportUrl: string): Promise<InstallResult> {
  const manifest = await fetchManifestAt(transportUrl);
  const canonicalId = manifest.id || id;
  const before = loadInstalled();
  const replaced = before.some((a) => a.id === canonicalId);
  const next = before.filter((a) => a.transportUrl !== transportUrl);
  next.push({ id: canonicalId, transportUrl, installedAt: Date.now(), manifest });
  saveInstalled(next);
  const addon: Addon = { manifest, transportUrl };
  const push = await pushToStremio(addon, "install");
  const nuvio = nuvioConnected() ? await syncNuvioAddons() : null;
  return { addon, syncedToStremio: push.ok, syncError: push.syncError, syncErrorMessage: push.syncErrorMessage, nuvioSynced: nuvio ? nuvio.ok : null, replaced };
}

export async function installFromUrl(
  rawUrl: string,
  options: { replaceId?: string } = {},
): Promise<InstallResult> {
  const parsed = parseAddonUrl(rawUrl);
  if (parsed.kind === "error") throw new Error(parsed.message);
  const manifest = await fetchManifestAt(parsed.url);
  const id = manifest.id;
  const before = loadInstalled();
  const replaceId = options.replaceId && options.replaceId !== id ? options.replaceId : null;
  const replacedById = before.some((a) => a.id === id);
  const replacedByOld = replaceId != null && before.some((a) => a.id === replaceId);
  const next = before.filter((a) => a.transportUrl !== parsed.url && (!replaceId || a.id !== replaceId));
  next.push({ id, transportUrl: parsed.url, installedAt: Date.now(), manifest });
  saveInstalled(next);
  const addon: Addon = { manifest, transportUrl: parsed.url };
  const push = await pushToStremio(addon, "install");
  const syncedToStremio = push.ok;
  if (replaceId && replaceId !== id) {
    const authKey = readAuthKey();
    if (authKey) {
      try {
        const current = await getUserAddonsRaw(authKey);
        const trimmed = current ? current.filter((a) => a.manifest.id !== replaceId) : [];
        if (current && trimmed.length > 0 && trimmed.length !== current.length) {
          await setUserAddons(authKey, trimmed);
        }
      } catch {
        /* noop */
      }
    }
  }
  const nuvio = nuvioConnected() ? await syncNuvioAddons() : null;
  return { addon, syncedToStremio, syncError: push.syncError, syncErrorMessage: push.syncErrorMessage, nuvioSynced: nuvio ? nuvio.ok : null, replaced: replacedById || replacedByOld };
}

export async function uninstallAddon(id: string, transportUrl?: string): Promise<void> {
  const removed = transportUrl
    ? loadInstalled().filter((a) => a.transportUrl === transportUrl)
    : loadInstalled().filter((a) => a.id === id);
  const next = transportUrl
    ? loadInstalled().filter((a) => a.transportUrl !== transportUrl)
    : loadInstalled().filter((a) => a.id !== id);
  saveInstalled(next);
  if (removed.length > 0) {
    const disabled = loadDisabledAddons();
    let touched = false;
    for (const a of removed) if (disabled.delete(a.transportUrl)) touched = true;
    if (touched) saveDisabledAddons(disabled);
  }
  const authKey = readAuthKey();
  if (authKey) {
    // Strict read (null on failure): never write back a list built from a failed read.
    const current = await getUserAddonsRaw(authKey).catch(() => null);
    if (current) {
      const filtered = transportUrl
        ? current.filter((a) => a.transportUrl !== transportUrl)
        : current.filter((a) => a.manifest.id !== id);
      if (filtered.length > 0 && filtered.length !== current.length) {
        await setUserAddons(authKey, filtered).catch(() => {});
      }
    }
  }
  // Mirror the removal to Nuvio (full-replace push without the removed URL).
  if (nuvioConnected()) await syncNuvioAddons();
}

export async function fetchInstalledAddons(): Promise<Addon[]> {
  const list = loadInstalled();
  if (list.length === 0) return [];
  const tasks = list.map(async (entry): Promise<Addon | null> => {
    if (entry.manifest) {
      return { manifest: entry.manifest, transportUrl: entry.transportUrl };
    }
    try {
      const manifest = await fetchManifestAt(entry.transportUrl);
      const updated = loadInstalled().map((e) =>
        e.id === entry.id ? { ...e, manifest } : e,
      );
      saveInstalled(updated);
      return { manifest, transportUrl: entry.transportUrl };
    } catch {
      return null;
    }
  });
  const results = await Promise.all(tasks);
  return results.filter((a): a is Addon => a !== null);
}

export function manifestToConfigureUrl(transportUrl: string): string {
  return transportUrl.replace(/manifest\.json(\?.*)?$/i, "configure");
}

export function manifestToShareUrl(transportUrl: string, scheme: "https" | "stremio" = "https"): string {
  if (scheme === "stremio") {
    return transportUrl.replace(/^https?:\/\//i, "stremio://");
  }
  return transportUrl;
}

export function cometConfigFor(debridService: string, apiKey: string): string {
  const settings = {
    maxResultsPerResolution: 0,
    maxSize: 0,
    cachedOnly: false,
    sortCachedUncachedTogether: false,
    removeTrash: true,
    resultFormat: ["all"],
    debridServices: [{ service: debridService, apiKey: apiKey.trim() }],
    enableTorrent: true,
    deduplicateStreams: true,
    scrapeDebridAccountTorrents: false,
    debridStreamProxyPassword: "",
    languages: { required: [], allowed: [], exclude: [], preferred: [] },
    resolutions: {},
    options: {
      remove_ranks_under: -10000000000,
      allow_english_in_languages: false,
      remove_unknown_languages: false,
    },
  };
  return btoa(JSON.stringify(settings));
}

export function cometUrlFor(debridService: string, apiKey: string): string {
  const b64 = cometConfigFor(debridService, apiKey);
  return `https://comet.elfhosted.com/${b64}/manifest.json`;
}

export const COMET_ID = "comet.elfhosted.com";

export function cometKeyFromUrl(transportUrl: string): { service: string; apiKey: string } | null {
  const m = transportUrl.match(/comet\.elfhosted\.com\/([^/]+)\/manifest\.json/);
  if (!m) return null;
  try {
    const json = JSON.parse(atob(m[1]));
    const svc = json?.debridServices?.[0];
    if (!svc?.service || !svc?.apiKey) return null;
    return { service: svc.service, apiKey: svc.apiKey };
  } catch {
    return null;
  }
}

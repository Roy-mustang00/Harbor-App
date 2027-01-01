import { downloadText } from "@/lib/download-text";
import { loadBgImage, saveBgImage } from "@/lib/theme-storage";

declare const __APP_VERSION__: string;

const FORMAT = "harbor-backup";
const VERSION = 1;

export type Backup = {
  format: string;
  version: number;
  app: string;
  exportedAt: string;
  /** false: saved without API keys and sign-ins (a restore then keeps this device's). */
  secrets?: boolean;
  data: Record<string, string>;
  bgImage?: string | null;
};

const SETTINGS_KEY = "harbor.settings";

/** Sign-ins and own API apps kept under their own keys: left out of a backup without secrets. */
const SECRET_KEYS = new Set([
  "harbor.trakt.session.v1",
  "harbor.trakt.keys.v1",
  "harbor.simkl.session.v1",
  "harbor.simkl.keys.v1",
  "harbor.tvdb.token.v1",
]);

/** The settings that are keys or tokens, with the value an unset one has. */
const SECRET_SETTINGS: Record<string, string | number | null> = {
  tmdbKey: "",
  omdbKey: "",
  rpdbKey: "",
  fanartKey: "",
  tvdbKey: "",
  mdblistKey: "",
  aiSearchKey: "",
  opensubtitlesApiKey: "",
  jimakuToken: "",
  rdKey: "",
  tbKey: "",
  adKey: "",
  pmKey: "",
  dlKey: "",
  traktClientSecret: "",
  traktAccessToken: null,
  traktRefreshToken: null,
  traktExpiresAt: 0,
  togetherCfToken: "",
};
/** Webhook links carry their token in the address. */
const SECRET_WEBHOOK_FIELDS = ["discordUrl", "telegramUrl"] as const;

type Json = Record<string, unknown>;

function parseObject(raw: string | null | undefined): Json | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : null;
  } catch {
    return null;
  }
}

/** The settings as saved, with every key and token emptied. */
function settingsWithoutSecrets(raw: string): string {
  const obj = parseObject(raw);
  if (!obj) return raw;
  for (const [k, empty] of Object.entries(SECRET_SETTINGS)) {
    if (k in obj) obj[k] = empty;
  }
  const hooks = obj.webhooks;
  if (hooks && typeof hooks === "object") {
    for (const f of SECRET_WEBHOOK_FIELDS) {
      if (f in (hooks as Json)) (hooks as Json)[f] = "";
    }
  }
  return JSON.stringify(obj);
}

/** [restored] settings with this device's keys and tokens ([current]) put back in. */
function settingsKeepingSecrets(restored: string, current: string | null): string {
  const next = parseObject(restored);
  const cur = parseObject(current);
  if (!next || !cur) return restored;
  for (const k of Object.keys(SECRET_SETTINGS)) {
    if (k in cur) next[k] = cur[k];
  }
  const curHooks = cur.webhooks;
  if (curHooks && typeof curHooks === "object") {
    const hooks = next.webhooks && typeof next.webhooks === "object" ? (next.webhooks as Json) : {};
    for (const f of SECRET_WEBHOOK_FIELDS) {
      if (f in (curHooks as Json)) hooks[f] = (curHooks as Json)[f];
    }
    next.webhooks = hooks;
  }
  return JSON.stringify(next);
}

function isPortable(key: string): boolean {
  if (!key.startsWith("harbor.")) return false;
  if (key === "harbor.auth" || key.startsWith("harbor.auth.")) return false;
  // The stashed copy of a corrupt settings value: it can hold keys/tokens, and a
  // restore must neither export it nor delete the device's only recovery copy.
  if (key === "harbor.settings.corrupt-backup") return false;
  // Nuvio sessions (access + refresh tokens) never leave the device in a
  // backup, with or without secrets: the file is plain text.
  if (key.startsWith("harbor.nuvio.")) return false;
  if (key === "harbor.together.clientId") return false;
  return true;
}

/**
 * [includeSecrets] false (the default): API and debrid keys, webhook links and the Trakt / Simkl
 * sign-ins stay out of the file, which is plain text. Addon links and playlists are saved as they
 * are either way: they are the setup itself.
 */
export async function buildBackup(includeSecrets = false): Promise<Backup> {
  const data: Record<string, string> = {};
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (!key || !isPortable(key)) continue;
    if (!includeSecrets && SECRET_KEYS.has(key)) continue;
    const value = localStorage.getItem(key);
    if (value == null) continue;
    data[key] = !includeSecrets && key === SETTINGS_KEY ? settingsWithoutSecrets(value) : value;
  }
  const bgImage = await loadBgImage();
  return {
    format: FORMAT,
    version: VERSION,
    app: typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "dev",
    exportedAt: new Date().toISOString(),
    secrets: includeSecrets,
    data,
    ...(bgImage ? { bgImage } : {}),
  };
}

export async function downloadBackup(includeSecrets = false): Promise<boolean> {
  const backup = await buildBackup(includeSecrets);
  const text = JSON.stringify(backup, null, 2);
  const stamp = new Date().toISOString().slice(0, 10);
  return downloadText(`harbor-backup-${stamp}.harbx`, text, ["harbx"], "Marsa backup");
}

export type ParsedBackup = { ok: true; backup: Backup } | { ok: false; error: string };

/** Sanity caps: a real backup is localStorage's contents, not an archive. */
const MAX_BACKUP_CHARS = 32_000_000;
const MAX_BG_IMAGE_CHARS = 15_000_000;

/**
 * Everything that must hold before a restore touches storage. Returns an error
 * message, or null when the backup is safe to apply. A restore replaces the
 * whole setup, so anything malformed rejects the file outright instead of
 * being silently dropped halfway through: a partial restore is data loss.
 * The one exception is keys that never travel (sign-ins, Nuvio sessions):
 * those are ignored, as they were never part of a backup to begin with.
 */
function validateBackup(b: Partial<Backup>): string | null {
  if (b.format !== FORMAT) return "This is not a Marsa backup file.";
  if (b.version !== undefined) {
    if (typeof b.version !== "number" || !Number.isInteger(b.version) || b.version < 1) {
      return "This backup file is damaged (bad version).";
    }
    if (b.version > VERSION) {
      return "This backup was made by a newer Marsa. Update Marsa first, then restore it.";
    }
  }
  // A non-boolean here would flip whether this device's keys survive the restore.
  if (b.secrets !== undefined && typeof b.secrets !== "boolean") {
    return "This backup file is damaged (bad secrets flag).";
  }
  if (!b.data || typeof b.data !== "object" || Array.isArray(b.data)) {
    return "This backup has no data in it.";
  }
  let total = 0;
  let restorable = 0;
  for (const [k, v] of Object.entries(b.data)) {
    if (typeof v !== "string") {
      return "This backup file is damaged (an entry is not text). Nothing was restored.";
    }
    total += k.length + v.length;
    if (total > MAX_BACKUP_CHARS) return "This backup is too large to restore.";
    if (!isPortable(k)) continue;
    if (k.length > 256) return "This backup file is damaged (bad entry name).";
    restorable++;
    // The settings entry must at least be a settings object; per-key repair
    // happens on load, but restoring unparseable settings would wipe them.
    if (k === SETTINGS_KEY && !parseObject(v)) {
      return "This backup's settings are damaged. Nothing was restored.";
    }
  }
  if (restorable === 0) return "This backup contained nothing restorable.";
  if (b.bgImage !== undefined && b.bgImage !== null) {
    if (
      typeof b.bgImage !== "string" ||
      !b.bgImage.startsWith("data:image/") ||
      b.bgImage.length > MAX_BG_IMAGE_CHARS
    ) {
      return "This backup's background image is damaged. Nothing was restored.";
    }
  }
  return null;
}

export function parseBackup(text: string): ParsedBackup {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, error: "That file is not valid JSON." };
  }
  if (!json || typeof json !== "object" || Array.isArray(json)) {
    return { ok: false, error: "Unrecognized file." };
  }
  const b = json as Partial<Backup>;
  const invalid = validateBackup(b);
  if (invalid) return { ok: false, error: invalid };
  const data: Record<string, string> = {};
  for (const [k, v] of Object.entries(b.data as Record<string, string>)) {
    if (isPortable(k)) data[k] = v;
  }
  return {
    ok: true,
    backup: {
      format: FORMAT,
      version: typeof b.version === "number" ? b.version : VERSION,
      app: typeof b.app === "string" ? b.app : "unknown",
      exportedAt: typeof b.exportedAt === "string" ? b.exportedAt : "",
      ...(b.secrets === false ? { secrets: false } : {}),
      data,
      ...(b.bgImage !== undefined ? { bgImage: b.bgImage } : {}),
    },
  };
}

export function backupKeyCount(backup: Backup): number {
  return Object.keys(backup.data).length;
}

export async function applyBackup(backup: Backup): Promise<void> {
  // Validate the whole backup again here, not only in parseBackup: nothing is
  // deleted or overwritten until every entry is known-good.
  const invalid = validateBackup(backup);
  if (invalid) throw new Error(invalid);

  // A backup saved without keys and sign-ins leaves this device's in place (like the Stremio
  // sign-in): restoring it must not sign you out of Trakt or empty your API keys.
  const keepSecrets = backup.secrets === false;
  const currentSettings = keepSecrets ? localStorage.getItem(SETTINGS_KEY) : null;
  if (
    keepSecrets &&
    backup.data[SETTINGS_KEY] !== undefined &&
    currentSettings !== null &&
    !parseObject(currentSettings)
  ) {
    // This device's keys live inside its (unreadable) settings; restoring over
    // them would empty every key. Refuse before touching anything.
    throw new Error(
      "This device's settings could not be read, so its API keys could not be kept. Nothing was restored.",
    );
  }

  // The exact entries to write, computed up front.
  const entries: Array<[string, string]> = [];
  for (const [k, v] of Object.entries(backup.data)) {
    if (!isPortable(k)) continue;
    if (keepSecrets && SECRET_KEYS.has(k)) continue;
    entries.push([
      k,
      keepSecrets && k === SETTINGS_KEY ? settingsKeepingSecrets(v, currentSettings) : v,
    ]);
  }

  // Snapshot everything the restore would replace, so any failure partway
  // (quota, a rejected write) rolls back instead of leaving a half-restored
  // setup with the originals already deleted.
  const snapshot = new Map<string, string>();
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (!key || !isPortable(key)) continue;
    if (keepSecrets && SECRET_KEYS.has(key)) continue;
    const value = localStorage.getItem(key);
    if (value != null) snapshot.set(key, value);
  }
  const previousBgImage = backup.bgImage !== undefined ? await loadBgImage() : undefined;

  const rollback = async () => {
    const current: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key || !isPortable(key)) continue;
      if (keepSecrets && SECRET_KEYS.has(key)) continue;
      current.push(key);
    }
    for (const key of current) {
      try {
        localStorage.removeItem(key);
      } catch {
        /* keep rolling back the rest */
      }
    }
    for (const [k, v] of snapshot) {
      try {
        localStorage.setItem(k, v);
      } catch {
        /* keep rolling back the rest */
      }
    }
    if (previousBgImage !== undefined) {
      try {
        await saveBgImage(previousBgImage);
      } catch {
        /* background rollback is best-effort */
      }
    }
  };

  try {
    // Background first: if it cannot be saved, abort before localStorage is
    // touched at all (rollback then only has to put the old image back).
    if (backup.bgImage !== undefined && !(await saveBgImage(backup.bgImage))) {
      throw new Error("Could not restore the background image. Nothing was restored.");
    }
    for (const key of snapshot.keys()) localStorage.removeItem(key);
    for (const [k, v] of entries) {
      localStorage.setItem(k, v);
      if (localStorage.getItem(k) !== v) {
        throw new Error(`Restoring ${k} did not stick.`);
      }
    }
  } catch (e) {
    await rollback();
    throw e instanceof Error
      ? e
      : new Error("Could not restore that backup. Your current setup was kept.");
  }
}

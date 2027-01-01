import {
  DEFAULT_THEME,
  FONT_PAIRS,
  isKnownPreset,
  type CustomColors,
  type ThemeSettings,
} from "@/lib/theme";
import { languageName } from "@/lib/subtitles/language";
import { DEFAULT, STORAGE_KEY } from "./defaults";
import type { Settings } from "./types";

const HEX_RE = /^#[0-9a-f]{6}$/i;

/**
 * Where the untouched original is stashed before a repaired / explicitly replaced
 * settings value is written over it, so a corrupt value stays recoverable by hand.
 * Excluded from backups (see isPortable in backup.ts): it can hold keys/tokens.
 */
export const CORRUPT_SETTINGS_KEY = "harbor.settings.corrupt-backup";

export function stashCorruptSettings(raw: string | null | undefined): void {
  if (!raw) return;
  try {
    if (localStorage.getItem(CORRUPT_SETTINGS_KEY) !== raw) {
      localStorage.setItem(CORRUPT_SETTINGS_KEY, raw);
    }
  } catch {
    /* quota / unavailable: the stash is best-effort, never a reason to crash */
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function sanitizeCustomColors(c: unknown): CustomColors | null {
  if (!isPlainObject(c)) return null;
  const keys: Array<keyof CustomColors> = [
    "canvas",
    "surface",
    "elevated",
    "raised",
    "ink",
    "inkMuted",
    "inkSubtle",
    "edge",
    "accent",
    "danger",
  ];
  const out = {} as CustomColors;
  for (const k of keys) {
    const v = c[k];
    if (typeof v !== "string" || !HEX_RE.test(v)) return null;
    out[k] = v;
  }
  return out;
}

export function sanitizeTheme(t: Partial<ThemeSettings> | undefined): ThemeSettings {
  if (!isPlainObject(t)) return { ...DEFAULT_THEME };
  const isBuiltIn = typeof t.preset === "string" && t.preset !== "custom" && isKnownPreset(t.preset);
  const isUserPreset = typeof t.preset === "string" && t.preset.startsWith("user:");
  const isPreset = isBuiltIn || isUserPreset;
  const isCustom = t.preset === "custom";
  const fontOk = typeof t.fontPair === "string" && t.fontPair in FONT_PAIRS;
  const dimOk =
    typeof t.backgroundDim === "number" &&
    Number.isFinite(t.backgroundDim) &&
    t.backgroundDim >= 0 &&
    t.backgroundDim <= 1;
  const imgOk =
    t.backgroundImage == null ||
    (typeof t.backgroundImage === "string" && t.backgroundImage.length < 3_000_000);
  const customColors = sanitizeCustomColors(t.customColors);
  const preset: ThemeSettings["preset"] = isPreset
    ? (t.preset as ThemeSettings["preset"])
    : isCustom && customColors
      ? "custom"
      : DEFAULT_THEME.preset;
  return {
    preset,
    fontPair: fontOk ? (t.fontPair as ThemeSettings["fontPair"]) : DEFAULT_THEME.fontPair,
    backgroundDim: dimOk ? (t.backgroundDim as number) : DEFAULT_THEME.backgroundDim,
    backgroundImage: imgOk ? (t.backgroundImage ?? null) : null,
    customColors,
    customFontId: typeof t.customFontId === "string" ? t.customFontId : null,
  };
}

/* ------------------------------------------------------------------ *
 * Per-key validation.
 *
 * Stored settings are untrusted: an older build, a hand-edited file, a
 * half-written value or a restored backup can leave any single key with
 * the wrong type. Spreading that straight over DEFAULT used to let one
 * bad key (homeRows as a string, customFonts as [null], a scale of
 * 1e308, …) crash every render — and because the provider re-saves on
 * mount, the crash looped while the good keys were overwritten with
 * defaults. So every key is checked against the shape of its default:
 * a bad value falls back to that key's default alone, good keys keep
 * their stored values.
 * ------------------------------------------------------------------ */

/** String keys that only ever hold one of a fixed set of values. */
const ENUMS: Record<string, readonly string[]> = {
  posterEffect: ["blur", "fade", "off"],
  trailerQuality: ["auto", "360p", "720p", "1080p", "best"],
  badgePlacement: ["top", "bottom"],
  watchlistBadge: ["off", "topStart", "topEnd", "bottomStart", "bottomEnd"],
  episodeLayout: ["list", "strip", "grid"],
  episodeSort: ["oldest", "newest"],
  playerEngine: ["auto", "html5", "mpv"],
  playerChromeTheme: ["auto", "default", "stremio"],
  streamMode: ["both", "addons", "p2p"],
  subAlignX: ["left", "center", "right"],
  subAssOverride: ["no", "yes", "force", "scale", "strip"],
  subStyle: ["shadow", "outline", "box"],
  hoverPreviewPlacement: ["over", "side"],
  mpvQuality: ["balanced", "performance", "quality"],
  mpvHwdec: ["auto", "on", "off"],
  svpScope: ["all", "anime", "non-anime"],
  playerHdrStage: ["auto", "off", "always"],
  audioProfile: ["off", "bass", "voice", "bass-reduce", "night"],
  homeMode: ["harbor", "classic"],
  librarySort: ["recent", "title", "year"],
  streamFilterLevel: ["strict", "balanced", "off"],
  pickerLayout: ["condensed", "stremio"],
  streamSort: ["harbor", "addon"],
  seekBarStyle: ["flat", "glass", "pinstripe", "rainbow", "image"],
  seekDotShape: ["circle", "square", "image", "hidden"],
  calendarSource: ["library", "all", "trakt", "anticipated", "custom", "simkl", "simkl-anticipated"],
  iptvLiveContainer: ["ts", "m3u8"],
  uiLanguage: ["en", "ar"],
};

/** Scales where an absurd value makes the UI unusable (and settings unreachable). */
const SCALE_KEYS = new Set(["uiScale", "posterScale", "rowTitleScale", "playerTitleScale"]);

const STRING_ARRAY_KEYS = new Set([
  "preferredLanguages",
  "homeLanguages",
  "playerAnime4kShaders",
  "trackBlockWords",
  "sportsLeagues",
  "animeAnilistRowsHidden",
]);

const NUMBER_ARRAY_KEYS = new Set(["animeFavoriteGenres"]);

/** One-time migration flags persisted alongside the settings; kept only as booleans. */
const MIGRATION_FLAGS = [
  "_subStyleV2",
  "_subAssForceV1",
  "_subAssRespectV2",
  "_mpvEmbedV2",
  "_mpvEmbedV3",
  "_mpvEmbedV4",
  "_anime4kIndicatorOffV1",
  "_pickerLayoutStremio",
  "_stremioDeeplinkOnByDefault",
  "_streamSortAddonV1",
] as const;

type Repair = { count: number };

function cloneDefault(): Settings {
  return JSON.parse(JSON.stringify(DEFAULT)) as Settings;
}

function stringArray(v: unknown, fallback: string[], repair: Repair): string[] {
  if (!Array.isArray(v)) {
    repair.count++;
    return [...fallback];
  }
  const out = v.filter((x): x is string => typeof x === "string");
  if (out.length !== v.length) repair.count++;
  return out;
}

function numberArray(v: unknown, fallback: number[], repair: Repair): number[] {
  if (!Array.isArray(v)) {
    repair.count++;
    return [...fallback];
  }
  const out = v.filter((x): x is number => typeof x === "number" && Number.isFinite(x));
  if (out.length !== v.length) repair.count++;
  return out;
}

/** Record<string, string> (hotkeys, mpvTweaks, homeRows.renamed). */
function stringRecord(v: unknown, repair: Repair): Record<string, string> {
  if (!isPlainObject(v)) {
    repair.count++;
    return {};
  }
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v)) {
    if (typeof val === "string") out[k] = val;
    else repair.count++;
  }
  return out;
}

/**
 * A nested plain object whose default names every sub-key (streaming, hideContent,
 * webhooks, …): validate each sub-key against its own default, recursively.
 */
function nestedObject(
  v: unknown,
  fallback: Record<string, unknown>,
  repair: Repair,
): Record<string, unknown> {
  if (!isPlainObject(v)) {
    repair.count++;
    return JSON.parse(JSON.stringify(fallback)) as Record<string, unknown>;
  }
  const out: Record<string, unknown> = {};
  for (const [k, def] of Object.entries(fallback)) {
    out[k] = k in v ? validateValue(k, v[k], def, repair) : def;
  }
  return out;
}

function objectArray(
  v: unknown,
  repair: Repair,
  keep: (entry: Record<string, unknown>) => Record<string, unknown> | null,
): Array<Record<string, unknown>> {
  if (!Array.isArray(v)) {
    repair.count++;
    return [];
  }
  const out: Array<Record<string, unknown>> = [];
  for (const entry of v) {
    const kept = isPlainObject(entry) ? keep(entry) : null;
    if (kept) out.push(kept);
    else repair.count++;
  }
  return out;
}

function str(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}

function validateObjectArrayKey(key: string, v: unknown, repair: Repair): unknown {
  switch (key) {
    case "customFonts":
      return objectArray(v, repair, (e) =>
        str(e.id) != null && str(e.name) != null && str(e.dataUrl) != null
          ? { id: e.id, name: e.name, dataUrl: e.dataUrl, format: str(e.format) ?? "" }
          : null,
      );
    case "webhookRules":
      return objectArray(v, repair, (e) => {
        if (str(e.id) == null || str(e.name) == null) return null;
        if (!isPlainObject(e.trigger) || typeof e.trigger.event !== "string") return null;
        const channels = isPlainObject(e.channels) ? e.channels : {};
        return {
          id: e.id,
          name: e.name,
          enabled: e.enabled === true,
          trigger: e.trigger,
          channels: { discord: channels.discord === true, telegram: channels.telegram === true },
        };
      });
    case "iptvPlaylists":
      return objectArray(v, repair, (e) => {
        if (str(e.id) == null || str(e.name) == null || str(e.url) == null) return null;
        const out: Record<string, unknown> = { id: e.id, name: e.name, url: e.url };
        if (str(e.epgUrl) != null) out.epgUrl = e.epgUrl;
        if (e.kind === "m3u" || e.kind === "xtream" || e.kind === "epg") out.kind = e.kind;
        if (
          isPlainObject(e.xtream) &&
          str(e.xtream.server) != null &&
          str(e.xtream.username) != null &&
          str(e.xtream.password) != null
        ) {
          out.xtream = {
            server: e.xtream.server,
            username: e.xtream.username,
            password: e.xtream.password,
          };
        }
        return out;
      });
    case "customLists": {
      const sources = ["mdblist", "trakt", "tmdb", "letterboxd", "imdb", "mal", "anilist"];
      return objectArray(v, repair, (e) =>
        str(e.id) != null &&
        str(e.name) != null &&
        str(e.ref) != null &&
        typeof e.source === "string" &&
        sources.includes(e.source)
          ? {
              id: e.id,
              name: e.name,
              source: e.source,
              ref: e.ref,
              addedAt:
                typeof e.addedAt === "number" && Number.isFinite(e.addedAt) ? e.addedAt : 0,
            }
          : null,
      );
    }
    default:
      return undefined;
  }
}

function validateHomeRows(v: unknown, repair: Repair): Settings["homeRows"] {
  const def = DEFAULT.homeRows;
  if (!isPlainObject(v)) {
    repair.count++;
    return JSON.parse(JSON.stringify(def)) as Settings["homeRows"];
  }
  // customSources entries are rendered from id/title/folders; a malformed entry
  // (null, a string, folders not an array) must not take Home down with it.
  const storedSources: unknown = v.customSources ?? [];
  const customSources = Array.isArray(storedSources)
    ? storedSources.filter((sr) => {
        const ok =
          isPlainObject(sr) &&
          typeof sr.id === "string" &&
          typeof sr.title === "string" &&
          Array.isArray(sr.folders) &&
          sr.folders.every(
            (f) =>
              isPlainObject(f) && typeof f.id === "string" && typeof f.title === "string",
          );
        if (!ok) repair.count++;
        return ok;
      })
    : (repair.count++, []);
  return {
    order: stringArray(v.order ?? def.order, def.order, repair),
    hidden: stringArray(v.hidden ?? def.hidden, def.hidden, repair),
    renamed: stringRecord(v.renamed ?? def.renamed, repair),
    numerals: stringArray(v.numerals ?? def.numerals, def.numerals, repair),
    heroSource: typeof v.heroSource === "string" ? v.heroSource : null,
    customSources: customSources as Settings["homeRows"]["customSources"],
  };
}

function validateCustomCalendar(v: unknown, repair: Repair): Settings["customCalendar"] {
  const def = DEFAULT.customCalendar;
  if (!isPlainObject(v)) {
    repair.count++;
    return JSON.parse(JSON.stringify(def)) as Settings["customCalendar"];
  }
  const mediaTypes = isPlainObject(v.mediaTypes) ? v.mediaTypes : {};
  return {
    trackedPeople: objectArray(v.trackedPeople ?? def.trackedPeople, repair, (e) =>
      typeof e.id === "number" && Number.isFinite(e.id) && str(e.name) != null
        ? {
            id: e.id,
            name: e.name,
            profile: typeof e.profile === "string" ? e.profile : null,
            role: e.role === "acting" || e.role === "directing" ? e.role : "any",
          }
        : null,
    ) as Settings["customCalendar"]["trackedPeople"],
    includeTraktWatchlist: v.includeTraktWatchlist === true,
    includeTraktAnticipated: v.includeTraktAnticipated === true,
    genres: objectArray(v.genres ?? def.genres, repair, (e) =>
      typeof e.id === "number" && Number.isFinite(e.id) && str(e.name) != null
        ? { id: e.id, name: e.name, mediaType: e.mediaType === "tv" ? "tv" : "movie" }
        : null,
    ) as Settings["customCalendar"]["genres"],
    watchProviders: objectArray(v.watchProviders ?? def.watchProviders, repair, (e) =>
      typeof e.id === "number" && Number.isFinite(e.id) && str(e.name) != null
        ? { id: e.id, name: e.name }
        : null,
    ) as Settings["customCalendar"]["watchProviders"],
    originCountries: stringArray(v.originCountries ?? def.originCountries, def.originCountries, repair),
    mediaTypes: {
      movie: mediaTypes.movie !== false,
      tv: mediaTypes.tv !== false,
      anime: mediaTypes.anime !== false,
    },
  };
}

/** Validate one stored value against its default; fall back to the default alone. */
function validateValue(key: string, v: unknown, def: unknown, repair: Repair): unknown {
  // Keys with their own shape, whatever the default looks like.
  switch (key) {
    case "theme": {
      const theme = sanitizeTheme(isPlainObject(v) ? (v as Partial<ThemeSettings>) : undefined);
      if (!isPlainObject(v)) repair.count++;
      return theme;
    }
    case "homeRows":
      return validateHomeRows(v, repair);
    case "customCalendar":
      return validateCustomCalendar(v, repair);
    case "preferredSubLangs":
    case "preferredAudioLangs":
      return stringArray(v, def as string[], repair).map(languageName);
    case "harborColor":
      if (typeof v === "string" && HEX_RE.test(v)) return v;
      repair.count++;
      return def;
    case "customFonts":
    case "webhookRules":
    case "iptvPlaylists":
    case "customLists":
      return validateObjectArrayKey(key, v, repair);
    case "hotkeys":
    case "mpvTweaks":
      return stringRecord(v, repair);
  }
  if (STRING_ARRAY_KEYS.has(key)) return stringArray(v, def as string[], repair);
  if (NUMBER_ARRAY_KEYS.has(key)) return numberArray(v, def as number[], repair);

  if (typeof def === "boolean") {
    if (typeof v === "boolean") return v;
    repair.count++;
    return def;
  }
  if (typeof def === "number") {
    if (typeof v === "number" && Number.isFinite(v)) {
      if (SCALE_KEYS.has(key) && (v <= 0 || v > 5)) {
        repair.count++;
        return def;
      }
      return v;
    }
    repair.count++;
    return def;
  }
  if (typeof def === "string") {
    const allowed = ENUMS[key];
    if (typeof v === "string" && (!allowed || allowed.includes(v))) return v;
    repair.count++;
    return def;
  }
  if (def === null) {
    // Nullable strings: harborAvatar, the Trakt tokens / username.
    if (v === null || typeof v === "string") return v;
    repair.count++;
    return null;
  }
  if (Array.isArray(def)) {
    if (!Array.isArray(v)) {
      repair.count++;
      return [...def];
    }
    // Non-empty default arrays name their element type; empty ones are covered
    // by the key sets / object-array cases above.
    const sample: unknown = def[0];
    if (typeof sample === "string") return stringArray(v, def as string[], repair);
    if (typeof sample === "number") return numberArray(v, def as number[], repair);
    return v;
  }
  if (isPlainObject(def)) return nestedObject(v, def, repair);
  return def;
}

export type StoredSettingsLoad = {
  settings: Settings;
  /**
   * empty: nothing stored. ok: stored value used as-is. repaired: stored value
   * parsed, but one or more keys were invalid and fell back to their defaults.
   * unreadable: stored value is not a settings object at all — settings are the
   * defaults for this session and the original must NOT be overwritten on save
   * (see SettingsProvider); it may still be recoverable by hand.
   */
  status: "empty" | "ok" | "repaired" | "unreadable";
  raw: string | null;
};

/**
 * Load and validate settings. With no argument, reads localStorage; a raw string
 * argument validates that value instead (the settings file fallback).
 */
export function loadStoredSettingsWithStatus(rawOverride?: string | null): StoredSettingsLoad {
  let raw: string | null;
  if (rawOverride !== undefined) {
    raw = rawOverride;
  } else {
    try {
      raw = localStorage.getItem(STORAGE_KEY);
    } catch {
      raw = null;
    }
  }
  if (!raw) return { settings: cloneDefault(), status: "empty", raw: null };

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { settings: cloneDefault(), status: "unreadable", raw };
  }
  if (!isPlainObject(parsed)) {
    return { settings: cloneDefault(), status: "unreadable", raw };
  }

  const repair: Repair = { count: 0 };
  const out = cloneDefault() as unknown as Record<string, unknown>;
  for (const [key, def] of Object.entries(DEFAULT)) {
    if (key in parsed) out[key] = validateValue(key, parsed[key], def, repair);
  }
  // Forced subtitle-provider choices, as before.
  const subProviders = out.subProvidersEnabled as Settings["subProvidersEnabled"];
  out.subProvidersEnabled = { ...subProviders, wyzie: false, opensubtitles: true };

  const settings = out as unknown as Settings;
  const flags: Record<string, boolean> = {};
  for (const flag of MIGRATION_FLAGS) {
    if (typeof parsed[flag] === "boolean") flags[flag] = parsed[flag] as boolean;
  }
  if (!flags._pickerLayoutStremio) {
    if (settings.pickerLayout === "condensed") settings.pickerLayout = "stremio";
    flags._pickerLayoutStremio = true;
  }
  if (!flags._stremioDeeplinkOnByDefault) {
    settings.stremioDeeplinkInstall = true;
    flags._stremioDeeplinkOnByDefault = true;
  }
  if (!flags._streamSortAddonV1) {
    if (settings.streamSort === "harbor") settings.streamSort = "addon";
    flags._streamSortAddonV1 = true;
  }
  if (!flags._mpvEmbedV3) {
    settings.playerMpvEmbed = true;
    flags._mpvEmbedV3 = true;
  }
  if (!flags._mpvEmbedV4) {
    settings.playerMpvEmbed = true;
    flags._mpvEmbedV4 = true;
  }
  if (!flags._anime4kIndicatorOffV1) {
    settings.playerAnime4kIndicator = false;
    flags._anime4kIndicatorOffV1 = true;
  }
  if (!flags._subStyleV2) {
    if (settings.subFontSize === 55) settings.subFontSize = DEFAULT.subFontSize;
    if (settings.subBorderSize === 3) settings.subBorderSize = DEFAULT.subBorderSize;
    if (settings.subMarginY === 22) settings.subMarginY = DEFAULT.subMarginY;
    flags._subStyleV2 = true;
  }
  Object.assign(settings, flags);

  return { settings, status: repair.count > 0 ? "repaired" : "ok", raw };
}

export function loadStoredSettings(): Settings {
  return loadStoredSettingsWithStatus().settings;
}

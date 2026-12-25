import { ArrowDownToLine, CheckCircle2, Loader2, RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import { androidApi } from "@/lib/android";
import { useT } from "@/lib/i18n";
import {
  checkAndroidUpdate,
  installDownloadedAndroidUpdate,
  openAndroidUpdateInBrowser,
  startAndroidUpdate,
  useAndroidUpdate,
} from "@/lib/updater/android-update";

/**
 * The Android app's updates, at the top of the Settings page: the installed version, a check for
 * a newer one (also made by itself now and then), and the new version's download, which happens
 * inside the app and installs from there (the browser is only a fallback).
 */
export function AppUpdateCard() {
  const t = useT();
  const u = useAndroidUpdate();
  const [showNotes, setShowNotes] = useState(false);

  // Opening Settings looks for a new version (no more than every few hours by itself).
  useEffect(() => {
    void checkAndroidUpdate(false);
  }, []);

  if (!androidApi()) return null;

  const available = u.status === "available";
  const updating = available || u.status === "downloading" || u.status === "installing" || u.status === "permission";

  return (
    <div
      className={`flex flex-col gap-3 rounded-2xl p-4 ${
        updating ? "bg-accent-soft shadow-[inset_0_0_0_1px_var(--color-accent)]" : "bg-elevated/60 shadow-[inset_0_0_0_1px_var(--color-edge-soft)]"
      }`}
    >
      <div className="flex items-center gap-3">
        <span
          className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ${
            updating ? "bg-accent text-canvas" : "bg-canvas/60 text-ink-subtle"
          }`}
        >
          {u.status === "uptodate" ? <CheckCircle2 size={20} strokeWidth={1.8} /> : <ArrowDownToLine size={20} strokeWidth={1.8} />}
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-[14.5px] font-semibold text-ink">
            {updating && u.latest ? t("Marsa {version} available", { version: u.latest }) : t("Updates")}
          </p>
          {/* One line whatever it says, so the card keeps its height while checking (the list
              under it used to jump on every tap). */}
          <p className="truncate text-[12.5px] text-ink-muted">
            {u.status === "checking"
              ? t("Checking…")
              : u.status === "uptodate"
                ? `${t("Up to date")} · ${u.current}`
                : u.status === "error"
                  ? t("Couldn't check for updates.")
                  : updating
                    ? t("You have {version}.", { version: u.current })
                    : `Marsa ${u.current}`}
          </p>
        </div>
        {!updating && (
          <button
            type="button"
            onClick={() => void checkAndroidUpdate(true)}
            disabled={u.status === "checking"}
            className="flex h-9 shrink-0 items-center gap-1.5 rounded-full bg-canvas/70 px-3 text-[12.5px] font-semibold text-ink shadow-[inset_0_0_0_1px_var(--color-edge-soft)] disabled:opacity-60"
          >
            {u.status === "checking" ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} strokeWidth={2} />}
            {t("Check for updates")}
          </button>
        )}
      </div>

      {u.status === "error" && (
        <p className="text-[12px] leading-relaxed text-danger">
          {u.busy
            ? t("GitHub is limiting checks from your network right now. Try again in a little while.")
            : t("Check your internet connection and try again.")}
        </p>
      )}

      {updating && u.notes && (
        <div className="flex flex-col gap-1.5">
          <button
            type="button"
            onClick={() => setShowNotes((v) => !v)}
            className="w-fit text-[12.5px] font-semibold text-ink underline-offset-2 hover:underline"
          >
            {t("What's new")}
          </button>
          {showNotes && (
            <p className="max-h-48 overflow-y-auto whitespace-pre-line rounded-xl bg-canvas/50 p-3 text-[12.5px] leading-relaxed text-ink-muted">
              {u.notes}
            </p>
          )}
        </div>
      )}

      {updating && (
        <>
          {u.status === "downloading" ? (
            <div className="flex flex-col gap-2">
              <div className="h-2 overflow-hidden rounded-full bg-canvas/70">
                <div
                  className="h-full rounded-full bg-accent transition-[width] duration-200"
                  style={{ width: `${u.progress ?? 0}%` }}
                />
              </div>
              <p className="text-[12.5px] font-semibold text-ink-muted">
                {u.progress != null ? t("Downloading update… {percent}%", { percent: u.progress }) : t("Downloading update…")}
              </p>
            </div>
          ) : u.status === "installing" ? (
            <button
              type="button"
              disabled
              className="flex h-11 items-center justify-center gap-2 rounded-xl bg-ink text-[14px] font-semibold text-canvas opacity-70"
            >
              <Loader2 size={16} className="animate-spin" />
              {t("Installing…")}
            </button>
          ) : u.status === "permission" ? (
            <>
              <p className="text-[12.5px] leading-relaxed text-ink-muted">
                {t("The update is downloaded. Marsa needs your permission to install it: allow it in the system screen, then tap below.")}
              </p>
              <button
                type="button"
                onClick={() => installDownloadedAndroidUpdate()}
                className="flex h-11 items-center justify-center gap-2 rounded-xl bg-ink text-[14px] font-semibold text-canvas active:scale-[0.99]"
              >
                <ArrowDownToLine size={16} strokeWidth={2.2} />
                {t("Allow & install")}
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                onClick={() => startAndroidUpdate()}
                className="flex h-11 items-center justify-center gap-2 rounded-xl bg-ink text-[14px] font-semibold text-canvas active:scale-[0.99]"
              >
                <ArrowDownToLine size={16} strokeWidth={2.2} />
                {t("Update")}
              </button>
              {u.installError && (
                <>
                  <p className="text-[12px] leading-relaxed text-danger">
                    {u.installError === "checksum"
                      ? t("The downloaded file didn't match its checksum, so it wasn't installed. Try again.")
                      : t("The update couldn't be downloaded in the app. Check your connection and try again.")}
                  </p>
                  <button
                    type="button"
                    onClick={() => openAndroidUpdateInBrowser()}
                    className="w-fit text-[12.5px] font-semibold text-ink underline-offset-2 hover:underline"
                  >
                    {t("Download in browser instead")}
                  </button>
                </>
              )}
              {u.viaBrowser && (
                <p className="text-[12.5px] leading-relaxed text-ink-muted">
                  {t("The download opens in your browser. When it's done, open it to install the new version over this one.")}
                </p>
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}

import { useState } from "react";
import {
  clearNuvioSyncState,
  readNuvioSyncStatus,
  syncNuvioAddons,
} from "@/lib/addon-store";
import { useT } from "@/lib/i18n";
import { NuvioSignInError, nuvioSignIn, nuvioSignOut, readNuvioSession } from "@/lib/nuvio";

/**
 * Optional second account: Nuvio syncs addon URLs only, so addons too large
 * for the Stremio account (AIOMetadata) still follow the user. Stremio stays
 * the primary account; this only mirrors the addon list.
 */
export function NuvioCard() {
  const t = useT();
  const [session, setSession] = useState(() => readNuvioSession());
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(() => {
    const s = readNuvioSyncStatus();
    return s && !s.ok ? t("Last Nuvio sync failed. Your addons here are unchanged.") : null;
  });

  const runSync = async () => {
    const result = await syncNuvioAddons();
    setNote(
      result.ok
        ? result.added > 0
          ? t("Synced with Nuvio. {count} addon(s) brought in.", { count: result.added })
          : t("Synced with Nuvio.")
        : t("Nuvio sync failed. Your addons here are unchanged."),
    );
  };

  const onSignIn = async () => {
    if (busy || !email.trim() || !password) return;
    setBusy(true);
    setNote(null);
    try {
      const fresh = await nuvioSignIn(email, password);
      setSession(fresh);
      setPassword("");
      await runSync();
    } catch (err) {
      if (err instanceof NuvioSignInError && err.kind === "rate-limit") {
        setNote(
          err.waitMinutes
            ? t("Too many attempts — Nuvio is rate-limiting sign-ins. Wait about {minutes} minutes and try again.", {
                minutes: err.waitMinutes,
              })
            : t("Too many attempts — Nuvio is rate-limiting sign-ins. Wait a few minutes and try again."),
        );
      } else if (err instanceof NuvioSignInError && err.kind === "credentials") {
        setNote(t("Wrong email or password."));
      } else if (err instanceof NuvioSignInError && err.kind === "key") {
        setNote(t("Nuvio rejected the app key. This is an app problem, not your password."));
      } else if (err instanceof NuvioSignInError && err.kind === "network") {
        setNote(t("Couldn't reach Nuvio. Check your connection and try again."));
      } else {
        setNote(t("Nuvio sign-in failed. Check the email and password."));
      }
    } finally {
      setBusy(false);
    }
  };

  const onSyncNow = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await runSync();
    } finally {
      setBusy(false);
    }
  };

  const onSignOut = () => {
    nuvioSignOut();
    clearNuvioSyncState();
    setSession(null);
    setNote(null);
  };

  const inputClass =
    "h-10 w-full rounded-xl border border-edge-soft bg-elevated px-3 text-[13.5px] text-ink outline-none placeholder:text-ink-subtle focus:border-edge";

  return (
    <div className="flex flex-col gap-3 rounded-2xl border border-edge-soft bg-canvas/40 p-5">
      {session ? (
        <>
          <div className="flex items-center justify-between gap-4">
            <div className="flex min-w-0 flex-col">
              <span className="text-[10.5px] font-semibold uppercase tracking-[0.16em] text-ink-subtle">
                {t("Email")}
              </span>
              <span className="truncate font-mono text-[14.5px] text-ink">{session.email}</span>
            </div>
          </div>
          <div className="mt-1 flex items-center gap-2 border-t border-edge-soft/60 pt-3">
            <button
              onClick={() => void onSyncNow()}
              disabled={busy}
              className="flex h-10 items-center rounded-xl border border-edge-soft px-4 text-[12.5px] font-medium text-ink-muted transition-colors hover:border-edge hover:text-ink disabled:opacity-50"
            >
              {busy ? t("Syncing…") : t("Sync now")}
            </button>
            <button
              onClick={onSignOut}
              className="flex h-10 items-center rounded-xl border border-edge-soft px-4 text-[12.5px] font-medium text-ink-subtle transition-colors hover:border-danger/40 hover:bg-danger/10 hover:text-danger"
            >
              {t("Sign out")}
            </button>
          </div>
        </>
      ) : (
        <>
          <span className="text-[12.5px] text-ink-subtle">
            {t("Optional. Mirrors your addon list to Nuvio, including addons too large for Stremio.")}
          </span>
          <input
            type="email"
            autoComplete="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder={t("Email")}
            className={inputClass}
          />
          <input
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void onSignIn();
            }}
            placeholder={t("Password")}
            className={inputClass}
          />
          <button
            onClick={() => void onSignIn()}
            disabled={busy || !email.trim() || !password}
            className="flex h-10 items-center justify-center rounded-xl bg-ink px-4 text-[13px] font-semibold text-canvas transition-transform hover:scale-[1.01] disabled:opacity-50"
          >
            {busy ? t("Signing in…") : t("Sign in to Nuvio")}
          </button>
        </>
      )}
      {note && <span className="text-[12.5px] text-ink-subtle">{note}</span>}
    </div>
  );
}

import { useEffect, useRef, useState } from "react";
import {
  clearNuvioSyncState,
  readNuvioSyncStatus,
  syncNuvioAddons,
} from "@/lib/addon-store";
import { useT } from "@/lib/i18n";
import {
  NuvioSignInError,
  nuvioExchangeDeviceLogin,
  nuvioPollDeviceLogin,
  nuvioSignIn,
  nuvioSignOut,
  nuvioStartDeviceLogin,
  readNuvioSession,
  type NuvioDeviceLogin,
} from "@/lib/nuvio";
import { openUrl } from "@/lib/window";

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
  const [showPassword, setShowPassword] = useState(false);
  const [deviceLogin, setDeviceLogin] = useState<NuvioDeviceLogin | null>(null);
  const deviceLoginRef = useRef<NuvioDeviceLogin | null>(null);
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
        : result.error === "rate-limit"
          ? t("Nuvio is rate-limiting requests. Wait a few minutes and sync again — retrying now only extends the limit.")
          : result.error === "relogin"
            ? t("Your Nuvio session expired. Sign out and sign in again to keep syncing.")
            : t("Nuvio sync failed. Your addons here are unchanged."),
    );
  };

  const stopDeviceLogin = () => {
    deviceLoginRef.current = null;
    setDeviceLogin(null);
  };

  // Poll while a code is on screen; stops on approval, expiry, cancel, or
  // unmount. Interval comes from the server (min 3s), deadline from expiry.
  useEffect(() => {
    if (!deviceLogin) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = Date.parse(deviceLogin.expiresAt) || Date.now() + 5 * 60_000;
    const tick = async () => {
      if (cancelled || deviceLoginRef.current !== deviceLogin) return;
      if (Date.now() > deadline) {
        stopDeviceLogin();
        setNote(t("The code expired. Start again to get a new one."));
        return;
      }
      const status = await nuvioPollDeviceLogin(deviceLogin);
      if (cancelled || deviceLoginRef.current !== deviceLogin) return;
      if (status === "approved") {
        const fresh = await nuvioExchangeDeviceLogin(deviceLogin);
        stopDeviceLogin();
        if (fresh) {
          setSession(fresh);
          await runSync();
        } else {
          setNote(t("Approval received, but sign-in didn't finish. Try again."));
        }
        return;
      }
      if (status === "expired" || status === "used" || status === "cancelled") {
        stopDeviceLogin();
        setNote(t("The code expired. Start again to get a new one."));
        return;
      }
      // pending or a failed check: keep waiting until the deadline.
      timer = setTimeout(() => void tick(), Math.max(3, deviceLogin.pollIntervalSeconds) * 1000);
    };
    timer = setTimeout(() => void tick(), Math.max(3, deviceLogin.pollIntervalSeconds) * 1000);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deviceLogin]);

  const onStartDeviceLogin = async () => {
    if (busy || deviceLogin) return;
    setBusy(true);
    setNote(null);
    const login = await nuvioStartDeviceLogin();
    setBusy(false);
    if (!login) {
      setNote(t("Couldn't reach Nuvio. Check your connection and try again."));
      return;
    }
    deviceLoginRef.current = login;
    setDeviceLogin(login);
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
          {deviceLogin ? (
            <>
              <span className="text-[13px] text-ink-muted">
                {t("Open {site} and enter this code to approve sign-in:", { site: "nuvio.tv/link" })}
              </span>
              <span className="text-center font-mono text-[28px] font-bold tracking-[0.3em] text-ink">
                {deviceLogin.userCode}
              </span>
              <button
                onClick={() => openUrl(deviceLogin.verificationUriComplete)}
                className="flex h-10 items-center justify-center rounded-xl bg-ink px-4 text-[13px] font-semibold text-canvas transition-transform hover:scale-[1.01]"
              >
                {t("Open nuvio.tv/link")}
              </button>
              <span className="text-center text-[12.5px] text-ink-subtle">{t("Waiting for approval…")}</span>
              <button
                onClick={stopDeviceLogin}
                className="flex h-10 items-center justify-center rounded-xl border border-edge-soft px-4 text-[12.5px] font-medium text-ink-subtle transition-colors hover:border-edge hover:text-ink"
              >
                {t("Cancel")}
              </button>
            </>
          ) : (
            <>
              <button
                onClick={() => void onStartDeviceLogin()}
                disabled={busy}
                className="flex h-10 items-center justify-center rounded-xl bg-ink px-4 text-[13px] font-semibold text-canvas transition-transform hover:scale-[1.01] disabled:opacity-50"
              >
                {busy ? t("Signing in…") : t("Sign in with a code")}
              </button>
              {showPassword ? (
                <>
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
                    className="flex h-10 items-center justify-center rounded-xl border border-edge-soft px-4 text-[13px] font-semibold text-ink transition-colors hover:border-edge disabled:opacity-50"
                  >
                    {busy ? t("Signing in…") : t("Sign in to Nuvio")}
                  </button>
                </>
              ) : (
                <button
                  onClick={() => setShowPassword(true)}
                  className="text-center text-[12.5px] font-medium text-ink-subtle transition-colors hover:text-ink"
                >
                  {t("Use email and password instead")}
                </button>
              )}
            </>
          )}
        </>
      )}
      {note && <span className="text-[12.5px] text-ink-subtle">{note}</span>}
    </div>
  );
}

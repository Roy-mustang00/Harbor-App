# TEAM.md — ملف الفريق المشترك

Shared working file for Roy's Pachat team (ملهم, علياء/Hermes, Instinct, Antigravity).
One place for the bug list and decisions, instead of passing files around in chat.
Roy chose this over a Cloudflare Computer spike on 2027-01-02.

## Rules

- Roy is the approval gate: publishing, sending, paying, deleting, and releases need his word.
- Record the app version each bug was seen on.
- Top 10 numerals are frozen in the accepted 1.2.7 shape. Do not change them without Roy's explicit word.
- No private details, tokens, or personal URLs in this file.

## Current state

- Latest release: **1.3.3** (Top 10 numerals back to 1.2.7 shape, entry flash/hero jump fix, profile picker over native home). Roy's on-device test pending.
- Nuvio addon sync works (profile 1, device-code sign-in). Library/progress sync not started.
- Nuvio Custom Collections: consensus is read-only rendering first (`sync_pull_collections` only, no push, throwaway-account test first, skip unsupported sources gracefully). Not started; waits for Roy's word.

## Open bugs / audit leftovers

- [ ] Nuvio-side delete/disable/reorder reverted by local-wins sync — proper fix is a 3-way merge (separate design decision).
- [ ] Sync-race hardening beyond 1.3.0 (Nuvio and Stremio).
- [ ] Stremio push failure has no retry.
- [ ] Nuvio profile selection beyond profile 1 (`sync_pull_profiles` + picker).
- [ ] Device-login transient-error UI (poll failure shows no message).
- [ ] FLAG_SECURE "يتأكد": confirm screenshot blocking only happens on password/PIN screens.
- [ ] Anime posters via `{anyId}`: Roy's confirmation still pending.
- [ ] `transportUrl` exact-match comparison (`organize/page.tsx:69-70`): trailing slash, letter case, or a `manifest.json` suffix difference may make the same addon look duplicate / "on this device" only. Normalize URLs before comparing.
- [ ] Nuvio sync error messages (`src/views/settings/account/nuvio-card.tsx:39-52`): only `rate-limit` and `relogin` get their own message; shrink-guard abort, push failure (`push-failed`), account-changed abort, `pull-failed`, generic `failed`, and `error: null` failures all surface as one unified generic message ("Nuvio sync failed. Your addons here are unchanged."). Give each case its own clear message so the real cause is visible.

## Decisions log

- 2027-01-02 — Cloudflare Computer: team agreed it adds nothing now (everyone already has a persistent environment; containers are experimental and need a paid Cloudflare account). Roy chose this shared file in the repo instead of a spike.
- 2026-12-31 — Big bug-fix update before Collections, in batches Roy approved one by one: 1.3.0 data protection, 1.3.1 crash/player, 1.3.2 posters/Top 10, 1.3.3 numeral revert + entry/profile fixes.
- 2026-12-29/30 — Collections order: close Top 10 first, then read-only rendering with Roy's own session, no push; editor is a later separate decision.

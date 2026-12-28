# REC V1 checks

See [plan.md](plan.md) and [StrictDoc verification](../../refAInery-spec/requirements/rec-verification.sdoc). Results below describe the exercised cases, not exhaustive coverage of all acceptance criteria.

- [x] rec-01 — private v2 registration, setup, configuration reload and restart
- [x] rec-02/03 — nested OPML, inert RSS/Atom, stable identities and conditional public-only collection
- [x] rec-02 — workstation-only `settings.json`, server collection schedule, retained backoff and no client refresh command
- [x] rec-04 — SQLite snapshot, delta resume, receipts, rollback, late replay, scoped bulk action and archive retention
- [x] rec-05 — protected and local NOC routes, validation, unavailability and two-reader integration
- [x] rec-06 — HELM staged replacement, body reuse, optimistic outbox and Sync Status
- [x] rec-07 — shared Markdown rendering, safe links and mixed English/Japanese text
- [x] rec-08 — three factory rooms in both themes, collections above alphabetical feeds, aligned unread counts, folder and feed scopes, stable deep windows, read-only opening, canonical destinations and no REC Refresh button
- [x] rec-09 — offline text hydration, item-scoped media path, bounds and decoder checks
- [x] Host tests, static analysis, transport fixtures, normal and fixture Podman builds for both targets, `scripts/test-all.mjs --with-spec`, both chezmoi profile renders
- [x] Isolated `pw` and disposable iOS 6: browse, disconnect, open cached article, restart offline, reconnect, observe browser, mark unread offline on WASM, reload and watch iOS change. Verify folder mark-read and the summary distinction. See local `refAInery-helm/build/rec-verification/` for screenshots.
- [x] Local deployment: idle NOC restart, REC user service, regular HELM bundle verified byte-for-byte. Verified setup without subscriptions. No live publisher, physical device or production subscription writes used as test fixtures.

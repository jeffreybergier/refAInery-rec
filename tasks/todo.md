# REC V1 checks

See plan.md for dependencies and the individual StrictDoc verification cases. Run `npm test` in REC for each server slice, `npm test` in NOC for its routes and `make -j4 test analyze` in HELM for shared C.

- [ ] rec-01 main/peer: private v2 registration, disconnection and restart
- [ ] rec-02/03 feeds: nested OPML and inert normalized RSS/Atom items
- [ ] rec-02 collection: conditional public-only fetch, independent backoff and safe reload
- [ ] Checkpoint: fixture acquisition without any live network
- [ ] rec-04 library: bounded snapshot, resume, ordered changes and archive identity
- [ ] rec-04 reading: atomic receipts, replay, scoped bulk action and restart
- [ ] rec-05 NOC: protected and local HTTP, mutation boundaries, disconnect and recovery
- [ ] Checkpoint: isolated hub to two readers with independent cursors
- [ ] rec-06 sync: stage pages and bodies with progress in worker; preserve cache on reset
- [ ] rec-06 outbox: offline state, receipts and global sync health
- [ ] rec-07 reader: bounded shared Markdown layout and safe links
- [ ] Checkpoint: host unit tests and static analysis
- [ ] rec-08 panes: Home, scopes and counts, lists, reader, actions and destinations
- [ ] rec-09 assets: offline retention, mediated images and bounded decode
- [ ] Checkpoint: scripts/test-all.mjs --with-spec, both target builds and isolated Chromium/iOS journeys
- [ ] Local production: verify changed services, installed bundle and config without GitHub publication

# refAInery REC — feed reader

**Proposed V1 contract; not yet a running service.** REC collects public RSS and Atom items for one reader. Reading on one device updates the others, even if one was offline. REC has no client-facing port. HELM on iOS and in the browser talks only to NOC.

See the sibling [capability map](../refAInery-spec/requirements/rec-capability-map.md) and [acceptance criteria](../refAInery-spec/requirements/rec-rss.sdoc). They extend RF-SYS-053 for news without claiming video support.

## Configuration contract

The subscription source is `rec/subscriptions.opml` under the refAInery configuration directory (normally `~/.config/refainery`). A missing file on first launch means no subscriptions. An intentionally empty `<body/>` stops acquisition; a missing or malformed replacement does not clear the last good configuration. Example only, not a default subscription:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <head><title>REC</title></head>
  <body>
    <outline text="Technology">
      <outline text="Example" type="rss" xmlUrl="https://example.org/feed.xml"/>
    </outline>
  </body>
</opml>
```

Private server state belongs under the refAInery state directory, not in this checkout. The server keeps text and reading history when feeds rotate or subscriptions change. Client caches are bounded, credential-scoped and replaceable; unsent intentions are not cache entries.

## Development contract

- Same server conventions as NOC/MESS: Node.js ES modules, SQLite, `source/` for production and `tests/` for isolated `node:test` fixtures. Use a separate temporary config, state and transport for tests; never fetch live user subscriptions in a test.
- Use the existing NOC v2 module protocol and HELM shared C interfaces. Keep transport outside parsing and storage. Persist an explicit desired state, e.g. `{ operationId, itemId, read: true }`, never a toggle. Validate exact identifiers, types and bounds before writing. Keep the receipt, state and change atomic.
- Always preserve configured authentication and prior readable data on failure. Ask before destructive migrations, new runtime dependencies or changes to unrelated service modes. Never commit OPML, credentials, runtime databases or replicas. Do not publish repositories or commits without approval.

Verification commands from `~/Developer/refAInery` (the REC test command requires the implementation):

```sh
npm --prefix refAInery-rec test
scripts/test-all.mjs --with-spec
make -C refAInery-helm -j4 test analyze
(cd refAInery-helm && bash scripts/test_noc_fixture.sh)
(cd refAInery-helm && podman compose run --rm wasm-preview)
(cd refAInery-helm && podman compose run --rm ios-preview)
```

Run the cross-device acceptance cases with isolated NOC fixtures, Chromium and the disposable iOS 6 VM. A successful build, populated preview or valid trace graph is not evidence of a working two-device reader. Keep the legacy NOC routes. Deployment is local to this machine and requires verified shared-client parity, idle changed services and a recoverable prior bundle.

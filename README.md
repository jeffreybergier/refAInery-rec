# refAInery REC — feed reader

REC collects public RSS and Atom items for one reader. Reading on one device updates the others, even if one was offline. REC has no client-facing port. HELM on iOS and in the browser talks only to NOC.

See the sibling [capability map](../refAInery-spec/requirements/rec-capability-map.md) and [acceptance criteria](../refAInery-spec/requirements/rec-rss.sdoc). They extend RF-SYS-053 for news without claiming video support.

## Configuration contract

The subscription source is `rec/subscriptions.opml` under `REFAINERY_CONFIG_DIR`. A missing file on first launch means no subscriptions. An intentionally empty `<body/>` stops acquisition; a missing or malformed replacement does not clear the last good configuration. Example only, not a default subscription:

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

Keep personal settings in the private, chezmoi-managed `rec/settings.json` outside this checkout. Subscription exports and module credentials stay in separate local files, excluded from both source control and chezmoi. The server keeps text and reading history in the private refAInery state directory when feeds rotate or subscriptions change. Client caches are bounded, credential-scoped and replaceable; unsent intentions are not cache entries.

## Run the module

Use Node 22.19+ with `node:sqlite`. Run `npm ci` here. Set both directory variables in the private launcher (on the workstation, the chezmoi-managed user service). They must be relative to the REC checkout, regardless of where Node starts. Missing or absolute roots are rejected. Example for two sibling directories:

```sh
export REFAINERY_CONFIG_DIR=../private-config
export REFAINERY_STATE_DIR=../private-state
```

Under the configuration root, create `rec/` mode 0700 and a private `module.key` file containing 32 random bytes encoded as 64 lowercase hexadecimal digits. Use a distinct key; never copy another module’s key. Point `moduleKeyFiles.rec` at the same key in NOC's private routes configuration and restart NOC when idle. No inter-module route grants are needed. `npm start` connects to loopback `REFAINERY_NOC_MODULE_PORT` (default 8001). State lives in `rec/library.sqlite` under the state root. Keep both directories private and run a single instance.

On the workstation the user service is `refainery-rec.service`. Replace `subscriptions.opml` atomically with an owned UTF-8 file, not a symlink or group/world-writable file. It is checked between collection rounds; `systemctl --user reload refainery-rec.service` requests an immediate recheck. Open **HELM → REC**. The factory reading room receives library changes automatically. HELM cannot ask REC to fetch feeds, even through global Sync Now.

In `rec/settings.json`, set `refreshIntervalMinutes` to an integer from 1 through 1440 (default 15). Edit the source, preview the diff and apply this target. REC reloads the file between collection rounds or on SIGHUP. A change reschedules successful feeds from their last success, not from the edit time. Failures retain their independent backoff and Retry-After deadlines. Missing or invalid settings retain the last valid interval across restarts. Keep `module.key` and `subscriptions.opml` out of Git.

In V1 the publisher must supply UTF-8 RSS/Atom; there is no website extraction. Responses are limited to 4 MiB. Articles over 256 KiB are shortened and labeled as summaries. Identity is scoped by the subscription URL and uses publisher ID, then link, then title/date (plus body if untitled). A changed fallback fingerprint can create another article.

The server retains text versions and receipts; monitor disk space and back up SQLite consistently. HELM hydrates the newest 256 texts in batches of up to eight, and fetches older articles on demand. Its 128 MiB text budget excludes a pinned selection. Visible image references go through REC; only bounded JPEG/PNG responses are returned. Text remains available without the image. A bulk mark-read uses the displayed revision and may be rejected if the library changed; check the updated list and retry rather than silently marking new arrivals.

## YouTube media integration

The REC media wire is defined in the sibling [V1 wire contract](../refAInery-spec/requirements/media-wire.md). RSS cursors and receipts are unchanged. REC uses the same SQLite database, but catalog snapshots and media command receipts are separate. Completed files, incomplete work and artwork live under `rec/media/` in the private state root; `completed` and `work` must be on the same filesystem. The service holds an exclusive state lock and opens media reads only through its existing NOC connection.

The provider checks `rec/youtube.cookies.txt` under the private configuration root, outside media storage. The private Netscape jar must include current, secure YouTube cookies for `www.youtube.com`: `LOGIN_INFO` and a supported signing cookie (`SAPISID` or `__Secure-1PAPISID`/`__Secure-3PAPISID`). Missing or invalid credentials do not prevent RSS, catalog browsing or retrieval of existing completed files. Do not provision real credentials until the cookie path is unconditionally excluded from chezmoi on every host. Test with synthetic fixtures and disposable roots. The integration branch needs the provider, catalog, acquisition and viewing worker modules in the test assembly; do not point a launcher or service at a test assembly.

## Development contract

- Same server conventions as NOC/MESS: Node.js ES modules, SQLite, `source/` for production and `tests/` for isolated `node:test` fixtures. Use a separate temporary config, state and transport for tests; never fetch live user subscriptions in a test.
- Use the existing NOC v2 module protocol and HELM shared C interfaces. Keep transport outside parsing and storage. Persist an explicit desired state, e.g. `{ operationId, id, read: true }`, never a toggle. Validate exact identifiers, types and bounds before writing. Keep the receipt, state and change atomic.
- Preserve authentication and readable data on failure. Never commit personal settings, OPML, credentials, runtime databases or replicas.

Run `npm ci` and `npm test` inside this repository for standalone checks. For integration, use sibling `refAInery-noc`, `refAInery-helm` and `refAInery-mess` checkouts with their dependencies installed. Run these commands from their common parent:

```sh
node --test refAInery-rec/tests/integration.mjs
make -C refAInery-helm -j4 test analyze
(cd refAInery-helm && bash scripts/test_noc_fixture.sh)
(cd refAInery-helm && podman compose run --rm wasm-preview system-test)
node refAInery-rec/tests/journey.mjs
(cd refAInery-helm && podman compose run --rm wasm-preview)
(cd refAInery-helm && podman compose run --rm ios-preview)
```

The journey uses `pw` and synthetic data. Both `REC_TEST_SHOTS` and the optional fixture directory are relative to the REC checkout. For the manual cross-device variant supply a private temporary directory containing `key.pem` and `cert.pem` (test-only TLS for 127.0.0.1) as the first argument. Use the generated `noc.profile`, fixture CA and SSH reverse tunnel for the printed port on a disposable iOS 6 VM with the `HELM_FILE_FIXTURE=1` IPA. Never use the normal server or an existing device profile. Signal the journey process with SIGUSR1 at each prompt: once after provisioning, again after opening Morning in Kyoto on the phone and reconnecting, finally after observing the phone change from Mark unread to Mark read. Remove the temporary directory and dispose of the session. A successful build, populated preview or valid trace graph is not evidence of a working two-device reader. Keep the legacy NOC routes. Deploy only after verifying shared-client parity, idle changed services and a recoverable prior bundle.

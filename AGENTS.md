# Open Suite (native, multi-organisation) — agent guide

Read `README.md` first for the architecture. This file is what an agent needs
that the code does not say.

## North star: speed (from the owner, 2026-12-05)

Speed is the product's north star. Every interaction (a click, a key, opening
anything) shows its result within 100 ms, and nothing may ever push one past
that: not a feature, not a fix, not a dependency. Check every change against
it before it merges: measure the interactions it touches (the `tests/perf*.cjs`
budgets, or a before/after timing for anything they do not cover) and put the
numbers in the pull request. A change that slows an interaction is not done,
however useful it is; find a way that keeps the speed or leave it out.

Never appear to do nothing (from the owner, 2027-01-02). When a result can't
be ready within 100 ms, for example a file that isn't cached or an upload on a
slow connection, show progress within 100 ms, inside the component the person
used: a bar with real progress where the size is known. If it fails, say so
there, with a way to retry. This is for waits we can't remove, and never a
substitute for making something fast. How: "Showing progress" below.

## Product rules (from the owner, 2026-11-21)

- It is just "Open Suite". No other product's name, logo, theme or UI style
  may reach the screen. The engines (Stalwart, Tuwunel, LiveKit, IronCalc,
  Tiptap) are implementation details: never surface their names in the UI or
  in user-facing text.
- One app, one sign-in. Never add a second login, an SSO hop, an iframe of
  another app's UI, or a second origin.
- Light: one server, native installs (nginx, systemd). No Docker, no
  Kubernetes, no extra resident services without a strong reason.
- Fast: a returning user gets a usable screen within 100 ms, with no loading
  state for anything the device already holds. `tests/perf.cjs` enforces the
  budgets; run it after any change to loading, routing, the editors or the
  data layers. What the device does not hold shows its progress within 100 ms
  where the person clicked, never nothing (the north star above);
  `tests/e2e-progress.cjs` enforces that.
- Sovereign: European hosting, no US service in the data path.

## Custom apps (added 2026-12-31)

Read [`CUSTOM_APPS.md`](CUSTOM_APPS.md) before creating or modifying a custom app.
- Drop-in frontend apps live in `web/src/custom-apps/<slug>/` (tracked) or `web/src/custom-apps/local/<slug>/` (gitignored, staged via `OS_CUSTOM_APPS=/path` in `deploy/deploy.sh`).
- Backend permissions + versioned delta record store live in `server/customapps.go`; `boot.apps` carries the caller's enabled & accessible apps so the rail paints in 0 ms.
- Admin enable/disable and per-user/group/tab access rules live in **Admin → Apps** (`web/src/apps/apps-admin.jsx`).
- Example reference app: `web/src/custom-apps/boards/` (Kanban board).

## How the 100 ms rule is met (do not break these)

- The service worker serves `/?shell` (no user data) for every navigation;
  the first server HTML inlines the boot object instead. Never cache a
  response that contains one person's data in the service worker.
- `lib/store.js` restores the boot object from `localStorage`; `refreshBoot()`
  reconciles it and discards a snapshot that overlapped a local write
  (otherwise a new document vanishes when a stale snapshot lands). The boot
  object carries the 100 most recent documents only, for the first screen;
  `refreshBoot()` asks for none (`/api/boot?docs=0`). The whole list
  (`docs` in `lib/store.js`) comes from the drive's copy.
- The drive (folders, files and documents) is followed by version, never
  reloaded whole (`server/drive.go`, `lib/files.js`). Every change calls
  `driveChanged(org, changes...)`, which raises `orgs.drive_seq` and records
  what changed in `drive_changes`. A device asks `GET /api/files?since=<its
  version>` and gets `unchanged`, or the items to add or replace with `gone`,
  `goneDocs` and `deep`, or `resync`. Only a device with no version lists from
  the start, in pages (`?cursor=`, `next`), with the permission check before
  any limit. The copy is one IndexedDB record per item (`opensuite-drive`),
  written with the version in one transaction, and only when no write is in
  flight. A new write path that changes what someone sees in the drive must
  call `driveChanged` (a folder change that reaches its contents:
  `folderChange`), or `driveReset` when it cannot say what changed (group
  membership: that person; removing a person: the organisation). A change
  that may take an item out of someone's sight (a share or the organisation's
  access removed, a move, the trash, a delete) reads who could open it
  before anything is written and records them with the change:
  `change.lostBy(s.seenBy(kind, id))`. Only they are told the item is gone;
  nobody is sent the id of an item they never could open
  (`TestDriveUnseenChanges`). The delta cases are in `TestDriveDeltas`: add
  the new case there.
- New documents, sheets and meetings mint their id on the client and open at
  once; the server call happens behind (`lib/docs.js`).
- The three heavy chunks (editor, sheet, call) load at idle and then
  "rehearse" and prewarm recent documents into memory, including fetching
  ones this device has never held (`/api/docs/{id}/state`).
- Editors mount in a layout effect so content is in the frame after the click.
- A document opens in a spare editor (`makeSpare` in `apps/editor.jsx`),
  made at idle after sign-in and then just after each document's first
  paint, never at idle between clicks (it is ~25 ms of extensions, schema
  and plugins, and landed on the next click). The text goes in while it is
  off the page, then the view joins the page. The editor's base style stays
  in the page. Transactions from the shared document skip autolink, and the
  device store (y-indexeddb) opens after the first paint when the document
  was in memory, and is folded to one entry at idle (it writes the whole
  document again on every open).

## Showing progress (added 2027-01-02)

For a wait that can't be removed: a file not on the device, an upload, a
conversion. First try to remove it. `lib/progress.js` keeps the waits,
`ui.jsx` draws them, and nothing else should draw a bar of its own.

- **Work someone asked for** runs in `during(key, { doing, name }, fn)`, and
  the component they used draws `<Wait k={key} />`. It never throws: a failure
  stays in the component with why and Retry, which runs `fn` again, so what
  follows the work belongs inside `fn`. Work chosen from a menu, with no
  component of its own (an export, an import), takes `place: 'toast'` and shows
  at the bottom of the window. Use `late: true` when the click has shown its
  result already (a message being sent): it then shows only after a second.
- **Downloads** go through `fetchBlob` (or `DownloadLink` for a link that
  saves a file), **uploads** through `sendBlob`. Both say how far they are, and
  give up when the connection goes or nothing has moved for a minute. A plain
  `fetch` of a file does neither and can hang for ever. Pass the size if it is
  known. A prefetch passes a `key`, and the wait for it `from: key`, so a click
  during the prefetch shows how far that is and does not start again.
- **A place that fills** (a viewer, a list, an editor) draws `<Loading>` and, when
  it could not, `<Failed onRetry>`. An editor whose document is not on the
  device draws `<Arriving>` over its page, never an empty one that looks real.
- **No flash.** The bar is in the page from the click on, and CSS holds it back
  50 ms (`wait-in` in `style.css`), so what is on the device opens without one.
  Never hold it back with a timer or an effect: those run late on a busy page.
- **Known size:** a bar that fills, with the percentage. **Unknown:** a moving stripe, with
  how much has come. Never invent a percentage.
- **Screen readers** get `role="progressbar"`, and one sentence when a wait
  lasts over 600 ms, one when it ends and one when it fails (`spoken`).
- Over 200 MB, and in the Android app, a download is the browser's or the
  phone's own, which has its own progress; a notice says so.
- A streamed answer that breaks halfway must break the connection
  (`cutShort` in `server/mailzip.go`). Returning ends it like a whole one, and
  the person is left with a file that doesn't open.
- Failed and running uploads in Files hold back an app update (`beforeUpdate`
  in `lib/files.js`): a reload would lose them.

Checks: `tests/progress-unit.mjs`, and `tests/e2e-progress.cjs`, which makes the
connection slow, cuts it and refuses requests, and fails when a click shows
nothing within 100 ms or something on the device shows a bar. Run it also with
`OS_PHONE=1`. Add a check there for any new wait.

## Back and Escape (added 2026-12-08)

One model on every screen, in `web/src/lib/router.js`. The phone's Back is
the browser's Back; Escape is the same thing on the desktop. Each press goes
one step back to where the person came from, never two, never nowhere, and
leaves the site only when the app has nothing behind.

- A page is an address; `navigate()` pushes it. Every entry carries `n`,
  `pg` (its page's n), `d` (app entries behind it; 0 means Back leaves) and
  `from` (the address behind). `back(fallback)` is a screen's own Back
  button (history.back when `d > 0`, else the fallback in place);
  `backLabel(fallback)` names it ("Back to Mail"); `up(to)` goes to a
  parent (a chat's list) without leaving a step that returns.
- A layer is a step inside a page with no address (a mail conversation, a
  contact): `openLayer(name, data)` / `closeLayer(name)`, read with
  `layer(name)`. Its data is in the history entry, so Back from a file opened
  in a mail shows the same mail. `{push: false}` for a `?open=` link.
- An overlay (dialog, menu, popover, viewer, compose, panel, the search
  palette, any slide-out) is a step while open: `useBack(open, close)` in a
  component, or `const release = pushBack(close)` outside one (call
  `release()` when it closes by itself). Back and Escape call `close`; a
  navigation closes them all; their entries never stay behind. `Modal`,
  `Menu` and `Popover` in `ui.jsx` register themselves. Never add a
  window-level Escape listener for an overlay.
- Escape: the router's keydown listener runs first. It closes the top
  overlay at once; otherwise, after every listener had the key (a
  MessageChannel task, not a timer), it closes the open layer or leaves a
  document (`/d/`, `/s/`, `/p/`, `/files/file/`) by `back('/files')`. A
  screen that uses Escape first (a selected slide box, a cell being typed)
  calls `preventDefault`; Escape typed in a field is the field's.
  ProseMirror prevents every Escape, so the docs editor hands an unused one
  back with `escapeUnused(e)`.
- Coming back is drawn from memory in the same frame: no refetch. The app's
  own Back (Escape, a Back arrow) shows the entry behind at once from the
  entries it wrote (`prev`), without waiting the ~50 ms the browser takes to
  traverse; the popstate then only confirms it. Scroll
  positions are kept with `useKeepScroll(ref, name, {page, deps})` (by entry,
  or by page for a list under a layer); which messages of a thread were
  expanded is kept per thread in `mail.jsx`.
- `tests/e2e-back.cjs` walks every flow at phone (412×915) and desktop size
  with Back and Escape; run it after any change to navigation or overlays.

## App updates (added 2026-12-08)

`web/src/sw.js`, `web/src/lib/update.js`, the update toast in `Toasts`
(`ui.jsx`), `tests/e2e-update.cjs`.

- **Version.** `vite.config.js` hashes the kept assets, `index.html` and
  `sw.js` into the build's version and writes it into `sw.js` and into
  `index.html` (`<meta name="os-version">`), so the page knows what it runs.
  Any change to the build changes `sw.js`, which is what the browser's
  update check compares.
- **Finding out.** The browser's own check (one request for `sw.js`, served
  `no-cache`): on load, on coming back to the front (an installed app
  resumed; at most once a minute), on `online`, and every 30 minutes while
  visible. No polling of anything else. Within about half a minute of a
  worker's first install Chrome can hold an update check back for 15 to 30
  s; `tests/e2e-update.cjs` allows 90 s for that.
- **Taking over.** The new worker fetches the build (unchanged files come
  from the HTTP cache) and calls `skipWaiting`. Chrome still keeps it
  waiting while it judges the old worker busy: in `tests/e2e-update.cjs`
  it stayed waiting for minutes (the requests open were the event streams
  and the PDF viewer's worker script). So nothing waits for activation: a page asks the
  newest worker (`reg.waiting || reg.active`) for its `os-version` once it
  is installed, and shows "A new version of Open Suite is ready — Update"
  if it differs from its own; and while a worker waits, the old one serves
  navigations the waiting build's shell (`/waiting` in `opensuite-meta`,
  assets found through the any-cache fallback). So any load or reload after
  the download starts on the new build: never "two reloads". A page started
  on the waiting build ignores the older worker's answers (`e.source`).
- **Old pages keep working.** The worker keeps the previous build's cache
  (`opensuite-meta` remembers which) and falls back to any cache for
  `/assets/`; the build before that is deleted. On the server each release
  has its own web build, and the files under `/assets/` of the release before
  it are linked into it for 14 days after the last build that had them
  (`release_link_assets` in `deploy/release.sh`), so a page with no worker
  yet still finds the chunks of the build it started on.
- **A rolled-back deploy is one more update.** The version is a hash of the
  build, not a counter, so when the server goes back to the earlier release
  its `sw.js` is simply different again: the browser installs it, pages on
  the build that was taken back are offered it, and a page still on the
  earlier build withdraws its prompt (`verdict` in `lib/update.js`: the
  newest worker has the page's own build). The failed release's `/assets/`
  files are linked into the release that is restored, for a page that
  started on it meanwhile.
- **Nothing lost.** Update calls every `beforeUpdate` function and reloads
  only when all have settled (10 s at most; otherwise the toast says changes
  are not saved yet and stays): each `DocSocket` waits for the server to
  confirm its pending edits (documents, sheets, slides), a sheet commits a
  half-typed cell first, and Compose saves its draft. Anything new that
  holds unsaved work registers one.
- **Pushing an update (operator).** A normal deploy is enough: open pages
  show the prompt within seconds of being used or resumed, at most 30
  minutes for an idle open tab. To mark a release as required, deploy with
  `OS_UPDATE_REQUIRED=1` in front of the usual `deploy/deploy.sh` line: the
  prompt is the accent-coloured one, and a page applies it by itself (after
  saving, as above) whenever it is hidden. The next deploy without it is an
  ordinary one again.
- The service worker now registers on any secure context, so
  `http://<name>.localhost:<port>` (dev/run.sh) has it too and
  `tests/perf.cjs` runs locally (its chat hops need a server).

## Sync model

`server/docs.go` is format-agnostic: snapshot + ordered log of opaque updates,
each tagged with an 8-byte id for idempotent resend. Text documents send Yjs
updates (order-free). Spreadsheets send engine diffs (order-dependent), so the
client keeps `base + log (server order) + mine (unconfirmed)` and rebuilds in
server order when someone else's edit lands in between (`apps/sheet-core.js`).
A client offers a compacting snapshot only when its state equals a known
sequence number. A spreadsheet's unconfirmed edits are kept on the device
at once (`sheet-pending:<id>`, beside the confirmed copy `sheet:<id>`) and
resent as they are when it is opened again, so closing a sheet or tab while
offline or reconnecting loses nothing; panels register half-typed text in
`Sheet.beforeClose`.

Update ids are durable (`server/docops.go`): table `doc_ops` holds the id of
every stored update, compaction leaves them, and only ids more than `opKeep`
(16384) updates under the snapshot are forgotten; `docs.op_floor` is the
sequence below which that has happened. So a resend is recognised after the
room emptied, after compaction and after a restart. A spreadsheet sends
message 11 (`base seq, op, data`), naming the sequence the edit was made on;
an edit on top of unconfirmed ones names theirs. The server acknowledges a
known id with its stored sequence, appends an unknown one made at or above
the floor, and refuses the rest with message 12 (`op`): below the floor it
cannot tell a new edit from one it stored and forgot, and a version restore
raises the floor so edits made on the replaced state stay out. A refusal is
remembered (negative sequence in `doc_ops`). A refused edit never reaches
the shared sheet: the workbook as the person had it becomes a spreadsheet
of their own ("… (my unsaved changes)") and a message says so
(`Sheet.handOver`, `onRefused` in `sheet.jsx`). A tab on a bundle from
before message 11 still sends message 1; its base is where its connection
resumed from. Yjs documents have no base check. API and MCP writes to a
spreadsheet are stored only if the sequence is still the one the engine
read (`writeUpdate`), and run again otherwise.

The sheet folds its log into the base whenever nothing is unconfirmed and
the log has 150 diffs (`Sheet.fold`); only the author of the edit just
confirmed, or a device that has just caught up, uploads the snapshot.
While a connection catches up, arriving diffs are queued and the workbook
is brought up to date once at `synced`; replays recalculate once
(`replay` in `sheet-data.js`). Undo survives everything except a rebuild
(why a collision must rebuild: `web/scripts/probe-engine.mjs`).
`server/sheetsync_test.go` covers the server rules and
`tests/e2e-sheet-sync.cjs` the sheet with two devices.

A snapshot is a row of `doc_snaps` (`server/docsnaps.go`: `doc_id`, the
sequence number it covers, the bytes), never a column of `docs`. Inside the
`docs` row it made every read of a column stored behind it (`folder_id` in
the document list) and every write to the row (the sequence number on each
edit, a title) cost as much as the snapshot is large; `BenchmarkSnapLayout`
measures both layouts. Keep anything large out of `docs`. Write a snapshot
with `setSnap`; deleting a document deletes its snapshot through the foreign
key. A database from before 2026-12-22 is brought over by `moveDocSnaps`
when the server starts, before it listens: about 16 MB per transaction,
carrying on where it stopped if the process dies, then `DROP COLUMN` for
`snap` and `snap_seq`. It is called from `main`, not registered in
`migrations`, because those also run in the subcommands and `install.sh`
runs `mail-setup` from the new binary while the previous build still serves
and reads the old columns. Any later change that takes something away from
a running older build belongs beside it, not in `migrations`. A build from
before the move cannot serve a database after it; going back means
restoring a copy of the database taken before the upgrade.

Sync message 10 is plain text from a client with edit rights, for the search
index (sent when an editor closes or is hidden and at most every two minutes,
never per edit; see Search below). The hello message is `peer, may write,
index fresh, role, epoch` (role is one letter: o, e, c, v; the epoch is the
installation's timeline, see "Backups and restore"). A connection's right to
write is fixed when it
opens, so changing a document's sharing closes everyone else's connection
(`Hub.rejoin`); they reconnect and the editor follows the new role. 13 to 15
are free.

The editors say "Offline" only when `DocSocket` has had no connection for
4 s or the browser reports no network (`offline` handler); connecting and a
quick reconnect are not offline.

## File names and the PDF viewer (added 2026-12-04)

- **`fileIdentity`** (`server/filetype.go`) is the only place that decides a
  file's name and type: no recognised extension gets the type's; a generic
  type is replaced by the extension's or by sniffing (PDF, images, OOXML and
  OpenDocument by zip entries, legacy Office by the compound file's
  directory). Email/get answers are rewritten with it in `handleJMAP` and
  `mailCall`, so the browser never needs its own copy of the rules. Downloads
  carry the real type except what a browser could run as a script, a style
  sheet, a page or an SVG document of ours, which goes out as
  `application/octet-stream` (`downloadType`: `scriptTypes`, `activeTypes`,
  every text type not in `inertText`). `normType` answers only a well-formed
  `type/subtype`. No response made of uploaded bytes may echo a stored or
  asked-for type: pictures inside documents (`handleBlobGet`) show in place
  only as the raster types in `blobInline`, under `sandboxPolicy`.
- **PDFs** open in `apps/pdf-view.jsx` (pdf.js, lazy chunk), reached through
  `PreviewBody` in Files and `AttachmentPreview` (the mail overlay, driven by
  `pdfOpen` in `lib/pdf.js`). The 100 ms budget rests on: `warmPdf` at idle
  (worker started, a tiny document drawn once); `prefetchPdf` when a message
  with a PDF is read or a file is pointed at (bytes in memory and IndexedDB
  `pdf:*`, document parsed, page 1 drawn ahead at full-window size in
  `ahead`); and the closed viewer handing page 1 back to `ahead`. pdf.js data
  (fonts, wasm, ICC, cmaps) is copied to `/assets/pdfjs-<version>/` by
  `vite.config.js`. `tests/perf-pdf.cjs` measures click to first page; run
  it against the live demo too (OS_BASE), since a slow link changes the
  picture. Over a real network (2026-12-04, ~180 ms RTT): attachment fetches
  are `priority: 'high'` and the service worker's precache `low`; the
  IndexedDB lookup never holds up the network (`fromDevice`: the `pdf:index`
  key set, then a raced read, because the shared `kv` store queues reads
  behind the mail copy's large writes); the device write waits for idle;
  `keepPdf` puts the top-of-inbox PDFs on the device and draws the newest two
  ahead; the viewer draws neighbouring pages only after page 1's frame.
  A PDF uploaded from this device is parsed and drawn from its own bytes
  while it uploads (`holdPdf`, under a `local:` key renamed to the file's
  key when the server answers), so it opens at once the moment it lands. A
  page still being drawn ahead is in `ahead` as a promise; an opening waits
  for it instead of drawing the same page beside it.
  On a touch screen the viewer does its own pinch and double tap
  (`Pages.touch`); the browser's pinch is off there (`touch-action` in
  `pdf.css`), because it zoomed the whole app and one finger could then no
  longer move over the page. `tests/e2e-pdf-touch.cjs` checks it with real
  touch input.
- **Mail attachments** (2026-12-05, simplified 2026-12-07) are cards
  (`apps/attachments.jsx`, the only attachment code in `mail.jsx` is one
  `<Attachments>` line): fixed width, fixed-height thumbnail (picture, PDF
  page 1 via `pdfThumb`, else the type icon), name cut in the middle
  (`splitName`) so the extension shows, Download the only action floating
  on hover (always on touch), "Download all" = `GET /api/mail/zip/{name}`
  (`server/mailzip.go`, stored, streamed). From the owner: the default is to
  open in the app, Download is the way to download, and nothing else goes
  on a card ("we don't want a whole app in this one attachment icon"). So
  there is no Save to Files, folder choice or Open in … button; do not add
  them back. A click opens: PDFs and pictures in `AttachmentPreview` (its
  arrows step through the message's PDFs and pictures, Download is its only
  button; `ImageView` zooms), Word/OpenDocument text/.txt/.md in Docs,
  .xlsx/.ods/.csv in Sheets, .pptx in Slides (`opensAs`); anything else
  downloads, and Cmd/Ctrl-click is the browser's own. Pictures are fetched
  by their thumbnails at high priority (served cacheable, so the viewer is
  a cache hit) and in the background for the top-of-inbox conversations
  (`keepThreadFiles`). Checks: `tests/e2e-attachments.cjs` (layout, zip,
  viewer, opening in each editor, the same document again, from another
  device; OS_SHOTS=dir for screenshots) and the photo cases in
  `tests/perf-pdf.cjs`.
- **Attachments opened in an editor** (2026-12-07). `server/maildocs.go`
  keeps which document an attachment became, keyed by mailbox account,
  message id and blob id (`mail_docs`, cascading with the document), so a
  second open, another device and everyone in a group's mailbox get the
  same document (one opened from a group's mailbox is shared with the
  group, edit). New ones go in the opener's "From mail" folder at the top
  of My files, made on first need; no copy of the file is kept.
  `GET /api/mail/docs?email=` lists a message's, `POST /api/mail/docs`
  files one, or answers with the one made meanwhile (`mailDocsMu`). The
  100 ms rests on reading ahead: once a message has been on screen 400 ms
  (`DWELL`; starting even the requests in the frame that shows it slowed
  opening mail, and a passed-over message costs nothing), `warmAttachments`
  asks the server which became documents (their editors then `warmOne`
  them) and fetches the others' bytes at low priority; a text document is
  converted at once (not at idle, which could start it seconds late; only
  for a message still on screen, since conversions are limited to 30 a
  minute per person), then, at idle, `readImport` (`apps/docs.jsx`) makes the new document's first state on
  the device, one attachment at a time: Docs through `importState` (a
  throwaway editor, `apps/editor.jsx`), Sheets through the engine, Slides
  through `readDeck`, whose pictures get ids minted in the browser
  (`POST /api/blobs?id=`) and show from the file's bytes (`pictureSrc` in
  `slides-model.js`) until their upload, started by the open, lands. The
  click then mints the document's id, opens it as one already in memory
  (`openImport`) and tells the server behind (`createDoc`'s `send`). A click
  before the reading is done takes that attachment out of every wait. Files'
  "Open as …" and Import use the same `readImport`/`openImport`.

## Delivery status of sent mail (added 2026-12-05)

`server/delivery.go`, the `Delivery` panel and `.dl-*` in `apps/mail.jsx`,
`box.deliveries` in `lib/mail.js`, `tests/e2e-delivery.cjs`.

- **Where it comes from.** The engine's JMAP EmailSubmission keeps a
  `deliveryStatus` per recipient (`queued` with the engine's "250 Queued" =
  sending, `queued` with a 4xx = delayed, `yes`, `unknown`, `no`). Every
  EmailSubmission/get answer, the app's through `handleJMAP` and the API's,
  gets `osDelivery`: state, plain-language reason and the server's reply per
  recipient, and for delayed ones the retry schedule read from the engine's
  queue (`x:QueuedMessage`, matched by recipient and creation time). The
  browser has no copy of the rules. A conversation's submissions are asked
  for in the same request as the conversation (`threadIds` filter), and a
  cached one asks again only while a delivery is unsettled.
- **Why a watcher.** The engine pushes nothing when a delivery attempt ends
  (only an EmailSubmission change at creation), so every submission made
  through the app or the API is a row in `mail_deliveries`, checked by
  `deliveryWatch` (2 s, then backing off to 10 minutes) until every recipient
  has a final answer. A permanent failure sets `os-undelivered` on the sent
  message at once (an ordinary Email push: Sent shows a mark, the open
  conversation re-reads, and `tellUndelivered` raises a toast with an Open
  button; it rides on the folder-count request), then, 5 s later, files a
  non-delivery notice (`os-nondelivery`) in the Inbox of the mailbox it was
  sent from unless the engine's own bounce is already there.
- **Why the user in the 2026-12-04 report got no bounce.** The engine does
  write a bounce ("Failed to deliver message", from MAILER-DAEMON), but to the
  envelope sender. With `OS_MAIL_RELAY_SENDER` every message's envelope
  sender is the relay login, so the bounce went there and not to the person.
  That is why the app files its own notice when none arrived; DSN generation
  itself needs no setting. `undoStatus` stays `pending` after delivery and
  `dsnBlobIds` is always empty in Stalwart 1.1.1; do not rely on either.
- The engine forgets submissions after 3 days by default; `mailSetup` keeps
  them 30 days (`x:DataRetention`). Past that a failed message still shows
  "Not delivered" from its keyword, without detail.
- Locally: `node tests/fake-relay.cjs` and `OS_MAIL_RELAY=127.0.0.1:2525:relay:relay`
  for `dev/run.sh`; it refuses `reject@…` (550) and defers `later@…` (451).

## Mail drafts and folder actions (added 2026-12-05)

- A message being written belongs to its mailbox (`box.drafts`,
  `lib/mail-drafts.js`), not to the window (2027-01-02, after Gareth lost a
  draft on a phone with a bad connection). It is on the device 300 ms after
  a change, files included, and in Drafts on the server 2 s after one, at
  once on close, when another message or screen takes its place, and when
  the app goes to the background. What the server does not have yet is tried
  again after 2, 5 and then every 15 s, at `online`, and at the next start.
- A message cannot be edited, so each save is a new one that replaces the
  last. Each carries a mark of its own (`os-save-…`): when no answer came,
  the next save looks that mark up first, so there is no second draft.
  `os-draft-…` stays the same through every save: by it a device that shows
  an old copy finds the newer one (`latest`).
- Losing the connection is told once, by the app. A file that could not go
  up says so on itself and goes by itself later; no message per file.
- One tab looks after a draft or a waiting send (`lib/lock.js`); when it
  closes, another takes them up (`takeUpAfter`). An old tab can still be
  closing when the app is opened again.
- Sending is one state on the server, never two (2026-12-17, after a
  Kenton Asian send that went out, came back as a draft and was sent
  again): the store, the draft's removal and the submission are one
  request, which the server finishes even if the page goes away
  (`context.WithoutCancel` in `handleJMAP`); an app update waits for a send
  in flight and for the device copy (`box.send` registers `beforeUpdate`).
  The message is in the outbox on the device before the server is asked,
  with a mark (`os-out-…`) that is looked up before it is ever sent again.
  Only a 4xx is a refusal (a draft again, and the window comes back). Mail
  sent through an outside account has no such mark to look up, so it is
  never sent again by itself (`sendOutside`).
- On touch screens compose fits what the on-screen keyboard leaves
  (`useKeyboardFit`, `mail.css`): what does not fit scrolls, Send stays. On
  a phone on its side that is about 58 px, so the actions stand beside the
  text. Desktop emulation has no such keyboard: after a change here, check
  in Chrome on an Android emulator (`adb reverse tcp:PORT tcp:PORT`, tap
  with `adb shell input tap`, and compare Send's bottom edge with the `ime`
  frame in `adb shell dumpsys window`), upright and on its side, with Cc and
  four attachments.
- `tests/e2e-drafts-offline.cjs` has each of these on a bad connection. Run
  it alone: side by side its parts starve the shared browser.
- Forward carries the files of the whole conversation, each once.
- New messages are from the person's own address on every mailbox screen;
  only a reply to a group's mail goes from the group. Keyboard shortcuts
  are Gmail's (list in `shortcuts`, compose keys in `Compose`'s `onKey`).
- A group's mailbox starts only once `/api/boot` has confirmed the person
  is still in the group (`box.start` reads `myGroups`): a reload from the
  service worker's shell paints from the device's old boot object.
- `prewarm` in `apps/mail.jsx` draws the mail screen off the page at idle;
  the first Enter on a mail search result was 100 to 500 ms without it.
- Archive, Delete and Move act on the messages of the conversation that are
  in the folder on screen (`here` in `apps/mail.jsx`), so a reply stays in
  Sent; in a search or Starred, on all but those in Sent and Drafts.
  `moveTo` returns an undo.
- The device's copy of a mailbox can be read after the server has answered:
  `box.start` puts it under what is there, never over it. A message that must
  be in a conversation is named to `loadThread` (`holding`).
  `tests/e2e-popped-draft.cjs` forces that order.
- Search text goes through `textFilter`: the engine reads a lone "-" as an
  operator and then finds nothing.
- A search, in Mail and in the suite's search, is of every mailbox the person
  can open (`allBoxes`); in Mail the tabs above the results narrow it and All
  undoes that. So the open conversation's mailbox (`box`) can differ from the
  one whose folder is listed (`home`). Message and thread ids repeat between
  mailboxes: key anything by mailbox and id (`threadKey`), and give a link to
  a group's conversation its `&group=`. `tests/e2e-search-groups.cjs` checks it.
- In Mail's side menu at most one group or shared mailbox shows its folders
  (`unfolded`), and all can be folded: by its arrow, or by its name once its
  inbox is listed. Folding never changes what is listed; a folded mailbox is
  marked for whichever of its folders is. `tests/e2e-mail-fold.cjs` checks it.

## A message's HTML (added 2026-12-22)

- `lib/mail-html.js` is the only code that reads a message's HTML. It parses
  it apart and builds a new tree from lists of elements and attributes; it
  never edits the parsed tree and writes it out again. `mailHtml(html,
  picture)` is the message as read (styles and pictures too, for the
  script-less frame); `mailHtml(html)` and `mailNodes(html)` are its text and
  structure only, for a quote or a draft in the app's own page.
- Compose takes whatever it starts with through `mailNodes` and
  `replaceChildren`. Never give a message's HTML to the app's page to parse
  (`innerHTML`, `insertAdjacentHTML`, `dangerouslySetInnerHTML`): the check
  fails on any in `mail.jsx` or `mail-compose.jsx`.
- A message is shown as it was sent. `fitFrame` (`apps/mail.jsx`) only
  changes its size: one that runs past its frame, or squeezes its text into
  slivers on a phone, is laid out wider and scaled down, to 40% at most. Do
  not restyle mail to make it fit; that is what Reader view is for
  (`readerHtml`, the book in a message's heading): text, links, lists and
  tables of figures only. The frame breaks words only where one is wider than
  its line (`break-word`): `anywhere` lets a column shrink to a letter.
  `tests/e2e-mail-reader.cjs` checks both.
- The page scrolls, never a message's frame. `scrollHeight` is in whole
  pixels and may drop a fraction; a frame that much too short took the whole
  flick on a phone and the page stood still, so `fit` in `MessageBody` checks
  that the frame cannot scroll. It shows only where the browser's real pixel
  ratio is above 1, not an emulated one. `tests/e2e-mail-scroll.cjs`.
- To let another element or attribute through, add it to a list in that file
  and to the lists in `tests/e2e-mail-html.cjs`, which runs hostile messages
  through the file in a browser under the app's policy, and with
  `OS_E2E_USER`/`OS_E2E_PASS` through the app itself (read, reply, draft,
  forward).
- Quotes inside quotes are indented three levels and no further, by style
  only (`deepQuotes` in `mail.jsx`, `.compose-body` in `mail.css`); the
  message itself is untouched. `tests/e2e-deep-quotes.cjs`.

## Compose window and mail layout (added 2026-12-09)

`apps/mail-compose.jsx`, `ComposeWindow`, `mailView` and `Splitter` in
`apps/mail.jsx`, `tests/e2e-mail-view.cjs`.

- **Compose modes.** Minimised (`compose-min`: the title bar only; a click
  on the bar or the Minus button restores it) holds no Back/Escape step, so
  Back and Escape act on the page under it and the compose stays. Full
  screen is centred over a scrim; a click on the scrim returns it. "Open in
  a new window" (`popOut`) opens a blank window in the click (a browser
  allows a window only there, not after the save), saves the draft, then
  points the window at `/mail/compose?draft=&thread=[&group=]`; if the save
  fails the window closes and the compose comes back. That route renders
  `ComposeWindow` without the shell (with the file picker): it resumes the
  draft, closes itself after send, save or discard, and asks before the
  browser closes it with changes unsaved. Phones (≤ 760 px) have no full
  screen or pop out; minimised compose sits above the bottom bar.
- **Bar clicks.** Preact redraws between the button's click handler and
  the bar's, and Full screen swaps its icon, which takes the event's target
  off the page; so the bar asks `composedPath()` whether a button was hit,
  not `target.closest`.
- **Layout** (`localStorage` `os:mail-view`, the sliders menu beside the
  search box): reading pane right (default), below, or off (the
  conversation replaces the list, `.read-back` goes back); the list's width
  or height is dragged on `.mail-split` (a style change while dragging, saved
  on release; arrow keys move it 20 px, a double click forgets it), within
  260 px and leaving the conversation 360 px (CSS `min()`, so a smaller
  window never breaks a saved size); density spacious or compact (two lines,
  one line when the pane is below or off). Phones keep one column; the menu
  offers density only there.
- **Tests.** `tests/e2e-mail-view.cjs` covers all of this at 1440 × 900,
  412 × 915 and 360 × 780 and times the interactions (each under 100 ms).
  It stubs `window.open` (a real one would come to the front) and opens the
  popped window itself in a background tab that shares the sign-in
  (`open({ beside: page })` in `tests/browser.cjs`), with `window.close`
  stubbed.

## Push notifications (added 2026-12-10)

`server/webpush.go`, `push.go`, `pushchat.go`, `pushmail.go`; `web/src/sw.js`
(push, notificationclick); `apps/notifications.jsx` (Account →
Notifications); `tests/e2e-push.cjs`.

- **Web Push, our own code.** VAPID (RFC 8292) and aes128gcm (RFC 8291) on
  the Go standard library; `TestPushEncryptionVector` checks the RFC's
  vector. The VAPID key is derived from `OS_SECRET` (`derive("vapid")`): no
  file, nothing in install.sh, and it never changes unless the secret does
  (which would invalidate every subscription). Endpoints must be on the
  browsers' push services (`pushHosts`: Google, Mozilla, Apple, Microsoft);
  anything else is refused (no SSRF). The services only see ciphertext.
- **Devices.** `push_subs`, one row per browser subscription, with three
  switches (chat, calls, mail). Removed on 404/410 from the push service, on
  "all switches off", and for the demo organisation on every reset. Permission
  is only asked when a switch is turned on.
- **The offer** (`apps/push-prompt.jsx`, on Home and above the chat list,
  added 2026-12-21). Until then nobody found Account → Notifications, and
  Kenton Asian had no device subscribed a week after launch. Turn on sets all
  three switches (`setPush` in `lib/push.js`, shared with Account); Turn on
  or Not now hides it on that device for good (`os-push-offer`). On an
  iPhone outside the Home Screen it says how to add it instead. In checks,
  use `b.open({ persistent: true })`: a throwaway context cannot be granted
  the permission and the browser's prompt waits unseen.
- **Chat and calls** come from the chat engine: one HTTP pusher per person
  (`chatPusherSync`) with this server as gateway
  (`POST /_matrix/push/v1/notify`). The engine applies push rules, so mutes
  (an override rule with no actions, rule id = room id, set by `setMuted` in
  `lib/matrix.js`) and own messages never arrive. Tuwunel refuses gateways
  on private addresses, so the pusher points at `https://<domain>/…` and nginx
  passes that one path to the app (`OS_PUSH_GATEWAY` overrides it locally).
  The pushkey carries an HMAC; unknown keys are returned as rejected and the
  engine drops the pusher. A JWT-made chat account has no push rules until
  `GET /pushrules/global/` is called once; `setMuted` does that on a 404.
- **New conversations are invitations.** With the app closed nobody accepts
  them, and the engine pushes nothing for a room you are not in. The gateway
  gets the invitation (`.m.rule.invite_for_me`), accepts it as the app would,
  and tells what was said before the join (`chatAccept`).
- **Calls** are the Meet button's message (`Join the meeting: …/meet/<code>`).
  It rings ("X is calling", Join/Decline, requireInteraction, tag
  `call:<room>`) for 45 s, then becomes "Missed call". Joining (meet.go, or
  LiveKit's `participant_joined` webhook at `/api/meet/events`, set in
  livekit.yaml by install.sh) or Decline on any device sends a close push
  with the same tag.
- **Mail** is a goroutine per person with mail on, holding the mail engine's
  JMAP event source (Email changes), then Email/changes + Email/get: unseen,
  non-draft, in the Inbox, not from themselves, received in the last 15 min.
  Own mailbox only, not group mailboxes.
- **Service worker** shows nothing while a window of the app is focused and
  visible (Safari excepted: it revokes silent pushes), stacks a
  conversation's lines under one tag, and on click focuses a window and
  routes it (`os-open` message) or opens one.
- **Platform limits.** iOS only pushes to an app added to the home screen
  (16.4+), with no action buttons or requireInteraction. A PWA cannot ring
  like a phone call on a locked phone (no CallKit/ConnectionService).
- **Testing.** Against the demo, `tests/e2e-push.cjs` uses Google's real push
  service (the persistent Chrome receives, when chrome://gcm-internals shows a
  connection). Locally, with `OS_E2E_PUSH_SERVICE`, it plays the push service
  (the app must run with the same `OS_PUSH_TEST_SERVICE`) and hands each
  decrypted message to the service worker through DevTools. Chat needs a
  chat engine: locally, Tuwunel in podman with `ip_range_denylist = []` and
  `OS_PUSH_GATEWAY=http://host.containers.internal:<port>/_matrix/push/v1/notify`.

## The parts added on 2026-11-22

- **Search** (`server/search.go`, `lib/search.js`, `lib/search-sources.js`).
  The server never reads documents, so any editor that owns a `DocSocket`
  must set `sock.text = () => <plain text>` or its documents are found by
  title only. `doc_text` and `doc_fts` are kept by triggers on `docs`; do not
  write to them elsewhere. User input reaches FTS5 only through `ftsQuery`.
  Indexing is kept off the typing path at both ends (2026-12-23, #56; a
  400,000-character sheet used to hold the only write connection for 80 ms
  after every typing pause). In the browser an edit only marks the text due;
  `DocSocket` reads and sends it when the editor closes, on `pagehide`, when
  the tab is hidden, and otherwise at most every two minutes in idle time
  (`sock.text` may return a generator that reads a step at a time, as
  `sheetText` does). So text typed in an editor left open is searchable
  within two minutes, at once when it closes; after a tab that died without
  a word, when the next person who may edit opens the document (the hello's
  stale byte). On the server `indexText` only files the text in a queue
  (newer text replaces text still waiting; `s.indexed(id)` waits for it).
  One goroutine stores it as parts of 8 to 32 KB cut at line ends by content
  (`textParts`), one `doc_text` row each, writes only the rows that changed,
  at most `maxIndexWrite` per transaction, and stays off the writer as long
  as each transaction held it. FTS5's automerge is off; the same goroutine
  merges segments 32 pages at a time (`mergeSome`). Do not add a write to
  the index that is not bounded like these. Words of one search may be in
  different rows of a document, so `searchDocs` asks per word and joins per
  document; for a document of one row (under 8 KB) the scores and snippets
  are exactly the single query's (`TestSearchAsBefore`). `BenchmarkIndexSheet`
  and `BenchmarkSearchDocs` measure both on the server's own driver.
  A new source is one `addProvider` call; `local` must be synchronous and
  read memory only, anything async goes in `remote`. Rows never reorder and
  late results never push the selected row. While the text only grows, a
  server's earlier hits stay listed ("loose") until it answers the new
  text, since they may match on words they do not show (`Session.still`).
- **Files** (`server/files.go`, `lib/files.js`, `apps/files.jsx`). Uploaded
  content is untrusted and only ever served through `serveFile`: text of
  every kind as `text/plain`, unknown types as attachments, `nosniff`, and
  `Content-Security-Policy: sandbox` (PDF gets `default-src 'none'` without
  sandbox, because Chrome's viewer will not start inside one). Access is
  inherited from folders, so a move can grant ownership: `mayMove` is the
  guard on every move path. A document is filed by `docs.folder_id`. A new
  kind of document is one line each in `docKinds` (server and `lib/docs.js`)
  and `kindIcons`. The backup copies the whole data directory, `files`
  included ("Backups and restore").
  Content URLs carry the file's version (`contentUrl(file)`, `?v=updated`)
  and are then served cacheable, so what `warmFile`/`warmList` fetch ahead
  (pictures decoded, PDFs drawn; the folder on screen at idle, a row on
  hover) is what the preview shows. `GET /api/files/events` tells an open
  Files screen the drive's new version (`driveChanged` on every node and
  document write); it then asks what changed since its own (`syncFiles`).
  Storage in use is a counter (`orgs.usage`, `orgs.file_bytes`) kept by the
  triggers in `drive.go`; bytes that move to another table or column take
  their trigger with them (`TestUsageCounter`). "Open as …" and the
  Word/OpenDocument preview share one fetch-and-convert (`prepare`); it is
  run on hover and, for the first two such files in a folder, at idle, so
  the preview has its text in the first frame (conversions are rate
  limited to 30 a minute per person, so do not warm more).
- **Calendar and contacts** (`server/calendar.go`, `lib/calendar.js`,
  `lib/contacts.js`). They live in the mail engine and go through
  `/api/mail/jmap` with the same account pinning. `Principal/*` stays
  refused and `shareWith` is rejected; free/busy is a server endpoint scoped
  to the caller's organisation. The engine speaks the newer JSCalendar
  (`recurrenceRule` singular, `calendarAddress`). We write our own
  invitation mails (raw message: upload, `Email/import`,
  `EmailSubmission/set`) because the engine's carry its own branding; with
  `autoAddInvitations` on, the engine files incoming ones and applies
  answers. `ContactCard/parse` returns only the first card, so vCards are
  parsed in the browser.
- **Presentations** (`apps/slides*.js(x)`). A Yjs document; slides and
  elements are keyed by id and ordered by a number. Never move one by delete
  and re-insert: that drops what a colleague is typing. An empty deck is
  seeded with fixed ids, at once only when `isFresh(id)`, so two devices
  never make two first slides. `frameCss` and `textCss` are shared by the
  drawn box and the live editor; change them together.
- **Comments and suggestions** (`apps/doc-comments.js`, `doc-marks.js`).
  Threads live in the document's own Yjs state. The "comment" role may
  comment and suggest but the server cannot tell a comment from an edit, so
  it is a courtesy between colleagues, not a security boundary. "Clear
  formatting" must not use `unsetAllMarks` (it would strip comment and
  suggestion marks).
- **Version history** (`server/versions.go`). A version is the gzipped
  protocol frames, so it works for any kind. Documents restore as a client
  edit, as its own undo step (`stopCapturing`): joined to typing from a
  moment before, one Undo emptied the page. Spreadsheets restore on the
  server by swapping the log. `Hub.room` and `Hub.release` must be paired.
- **Charts** (`apps/sheet-charts.js`) are rows in a hidden sheet of the
  workbook, so they sync, version and undo like cells. Anything that walks
  worksheets must skip the hidden ones. The engine selects every sheet that
  is added (a colleague's diff and Undo included) and its copy and paste act
  on the selected sheet, so `Sheet.keepSheet` puts the open sheet back after
  every change. Excel downloads write them as Excel's own charts
  (`apps/xlsx-charts.js`: DrawingML parts, a `oneCellAnchor` so the size in
  pixels survives Excel's other column widths) and uploads read them back,
  from any program's file (elements are matched by local name, whatever
  the namespace prefix). The download patches the engine's zip with
  `apps/zip-patch.js` (pako, synchronous), not JSZip: JSZip's scheduler and
  the browser's CompressionStream each yield per part and pushed a download
  with charts past 100 ms. `rehearseXlsx` exports and imports a chart so
  that code is compiled before the first real download. Check a change with
  openpyxl and the ECMA-376 schemas (`dml-chart.xsd`,
  `dml-spreadsheetDrawing.xsd`); `web/scripts/check-headless.mjs` covers
  every type's round trip.

- **Call backgrounds** (`lib/backdrop.js`, `lib/matte.js`,
  `apps/backdrop.jsx`, added 2026-11-23). Blur and replacement run in the
  person's own browser on WebGL2. `@livekit/track-processors` supplies only
  the camera-stream plumbing (`ProcessorWrapper`); the picture pipeline is
  ours (`Matte`). Do not go back to that library's own `BackgroundProcessor`:
  it takes the model's yes/no mask at 256 pixels and stretches it, which
  gives stepped outlines, and it was tried and rejected twice (here, and in
  the earlier k3s suite). What makes ours smooth, in order of effect: the
  model's soft confidence instead of its category; a joint bilateral filter
  that moves the mask's edge onto real edges in the camera frame; steadying
  against the previous frame; a blur that ignores the person. The model is
  MediaPipe's `selfie_multiclass_256x256` (16 MB): the 250 KB
  `selfie_segmenter` leaves furniture attached to people and breaks hands.
  Judge any change at 3x zoom on a real photo or video, never on a
  thumbnail. The model draws into the same WebGL context, so `draw()` sets
  all the state it needs every frame. A graphics card that cannot keep up
  drops to asking the model every other frame (`light`). A touch screen
  (`pointer: coarse`) starts in light mode, refines the mask and blurs at
  640 px on the long side, and takes 5 x 5 refine taps instead of 9 x 9;
  `tests/e2e-backdrop.cjs` with `OS_PHONE=1` checks that path. The canvas
  and the picture sent stay the camera's size: the model resizes the shared
  canvas to its input, so drawing the output smaller left it in one corner
  with the rest black.
  The runtime and model are served from `/assets/seg-<version>/` (copied by
  `vite.config.js`, model committed under `web/public/assets/seg/`), never
  from the CDNs MediaPipe defaults to. Those files and `/assets/bg/` are
  left out of the service worker's list on purpose (40 MB on disk, 18 MB
  fetched). The call screen waits for `settled(track)` before publishing, so
  the real room is never sent while a chosen background is starting. No
  WebGL2 means no chooser (`supported`). The built-in scenes are drawn by
  `web/scripts/backgrounds.cjs`; rename the folder if they change.
  `tests/e2e-backdrop.cjs` reads the pixels; give it `OS_PORTRAIT` to judge
  edges on a real photo. Its first-effect wait includes the 18 MB download
  and has failed at about 15 s on a busy machine; rerun before suspecting
  the pipeline.
- **Call layout** (`lib/call-grid.js`, `tests/meet-unit.mjs`, added
  2026-12-21). The columns come from the stage's measured size: whichever
  count shows each person biggest, judged as a 4:3 picture on a wide stage
  and a square one on a tall stage. Two people sit side by side on a
  computer and one above the other on an upright phone.

- **Demo reset** (`server/demo.go`, `server/demo/`, added 2026-11-26). The
  organisation named by `OS_DEMO` is put back to `demo/seed.json` every
  morning and from Admin → All organisations. It runs inside the server, not
  as a command, because the server holds the sync hub: deleted documents'
  editors are disconnected (`Hub.evict`), and documents get new ids so no
  device copy merges into the fresh seed. Rows are chosen by the
  organisation's id and the engines are reached only through its own
  people's accounts; mail is imported, never submitted, and events are made
  with `sendSchedulingMessages: false` (`TestDemoReset` checks all of this).
  The documents, spreadsheet and deck are built by
  `web/scripts/demo-seed.mjs` with the app's own schema and engine
  (`apps/doc-format.js`, `apps/slides-doc.js` exist so it can import them);
  the pictures and PDF by `web/scripts/demo-pictures.cjs` in the test
  browser. Mails carry attachments (`attachments` in the seed, built into
  multipart/mixed by `demoBody`) so visitors see the cards, the PDF viewer
  and opening in Docs/Sheets/Slides at the top of ada's inbox: the flyer proof PDF and
  the press photo by `web/scripts/demo-attachments.cjs` (browser), the
  .docx/.xlsx/.pptx/.csv by `web/scripts/demo-office.py` (python-docx,
  openpyxl, python-pptx in a venv). Both write the same bytes on every run.
  `TestDemoSeed` checks each attachment's name, type and content agree;
  `TestDemoReset` reads ada's imported messages back as a mail program would.
  Comment authors and times are written as same-length stand-ins
  that `demoPersonalise` swaps at reset. A document seed must end in a
  paragraph, or the editor's trailing paragraph rewrites it on first open.
  Chat cannot run on macOS, so the chat part is only exercised on a server.

- **Public demo login** (`OS_DEMO_PUBLIC`, `demoSettings` and `demoPublic`
  in `server/demo.go`, added 2026-12-07). One login of `OS_DEMO` (ada, the
  owner) is filled in on the sign-in form, with a yellow sticky note beside
  the card (`.demo-overlay`, deliberately unlike the product) saying so and
  showing the login; Sign in is one `POST /api/login`. The boot object carries only that login's
  password (`boot.demo`), signed in or out, so the sign-in page has it after
  signing out. The server will not start if that login is in
  `OS_OPERATORS`: an operator rules every organisation. Limits, all checked
  on the server: the shared login cannot change its password or name, make
  API tokens (its own or an agent's) or approve OAuth connections; nobody
  can rename, demote, suspend, reset or remove it (`handleUserUpdate`,
  `handleUserDelete`); no route changes anyone's sign-in address. The demo
  organisation mails only addresses hosted here whatever its plan
  (`limitsFor`, used by `recipientsAllowed` and in boot and the admin
  overview). Its sign-in limit is 60 per 5 minutes per network address,
  not 10, because the password is public and visitors share networks. The
  app hides those controls and shows a `.demo-note` instead
  (`user.demo`, `org.demo`, `demoOutside` in `lib/store.js` for mail and
  invitations to other providers). Everything else, the plan's limits
  included, is as for any organisation; the morning reset is the cleanup.
  Tests: `server/demo_public_test.go`, the last part of
  `tests/e2e-signup.cjs`.

## Chat: reactions, edits, deletions, threads (added 2026-12-15)

- All four are standard Matrix relations, so other Matrix apps agree with
  ours: `m.reaction` (`m.annotation`), `m.replace` edits (only the sender's
  count, checked on display by `editOf`), redactions, and `m.thread` replies
  with the reply fallback. `lib/chat-rel.js` is the pure part
  (`tests/chat-unit.mjs`); `lib/matrix.js` sends them, shown at once and
  undone with a toast when the server refuses.
- Reactions and edits are filed by the message they point at (`room.reacts`,
  `room.edits`), not in timeline order: paging back brings them before
  their message. Thread replies live in `room.threads`, never in the
  timeline. `room.gone` remembers what was deleted here so a late copy
  (a reaction taken back before it was confirmed) is not shown. Reactions
  come only from what the device has synced or paged through (nothing is
  fetched per message); a thread's replies are fetched when it opens
  (`/relations`).
- A deleted message disappears, unless it started a thread: then it stays
  as "This message was deleted." so its replies keep their place.
- A thread is the conversation's address plus `?thread=<event id>`, so Back
  closes it. Below 1100 px it takes the conversation's place.
- Read receipts name the newest event in the room, thread replies included,
  or a thread reply would leave the conversation unread.
- Chat is kept on the device under `STORE` in `lib/matrix.js`, shared by
  every tab. A tab left open on an older build keeps syncing and writing
  its copy, so when a change makes an older build's copy wrong for the new
  one, rename `STORE`. Before `chat-2`, an old Mail tab that ignored
  deletions kept writing deleted messages back, and they reappeared on
  every reload of the new build (Kenton Asian, 2026-12-15).
- Live check: `tests/e2e-chat-actions.cjs` (needs the colleague from
  `tests/e2e.cjs`). Its short waits are 3 s, not 1 s: background tabs poll
  slowly and a 1 s wait failed with the element already on screen.

## Chat: files in messages, drafts, the outbox (added 2027-01-02)

- **Nothing is sent before Send.** A paste, a drop anywhere on the
  conversation or thread, the file picker and Files all call `addFiles`
  (`lib/chat-drafts.js`); the files wait in the box. They are uploaded on
  Send, not before, so a picture taken out again never left the device.
  Sharing from another app (`apps/share.jsx`) goes through `addShared`, which
  adds its text and files to what is already in that box. Any new way in
  should do the same.
- **One message is one event**, whatever it carries (`contentOf`, `partsOf`
  in `lib/chat-rel.js`; `chatContent`, `chatParts` in `server/chatfiles.go`:
  keep them in step). One file is the standard file message, its text the
  caption (`body` beside `filename`). Several are a gallery, MSC4274:
  msgtype `dm.filament.gallery` (the proposal's name until it is accepted;
  `m.gallery` is read too), files in `itemtypes`, text in `body`. So edits,
  deletions, reactions, threads, receipts and notifications need nothing
  special. Without a text `body` holds the file names, for apps that show
  only that and for the engine's search, which reads only `body`: a file
  sent with a text is found there by the text, not by its name.
- In the app such a message is `{ kind: 'files', body, files }`, a single
  picture from before included. An edit changes the text only.
- **Drafts** are kept per conversation and thread, in memory and on the
  device (`chat-draft:`, `chat-file:`). **The outbox** (`chat-out:`) holds
  each message until the engine confirms it: one that failed says "Not
  sent", with Try again and Remove, also after a reload. Trying again reuses
  the transaction id, so a message that had arrived is not sent twice, and
  files already uploaded are not uploaded again.
- Limits: 50 MB a file (the engine's and nginx's), 20 files a message.
- Live check: `tests/e2e-chat-files.cjs`; pure part: `tests/chat-files-unit.mjs`.
  Both, and `e2e-chat-actions.cjs`, run locally against Tuwunel in podman
  with a proxy that sends `/_matrix/` to it, as nginx does, except
  `createRoom`, `invite` and `push`, which go to the app.

## Staying signed in (added 2027-01-02)

- A session lasts 30 days from its last use, not from sign-in: `keepSession`
  (`server/auth.go`), called by `/api/boot` (every open and return to the
  app), renews the row and the cookie at most once a day. An expired, ended
  or suspended session is never renewed. Check: `TestSessionIsKeptWhileUsed`.

## Chat: names, the organisation boundary, sessions (added 2026-12-22)

The chat engine knows nothing of organisations: any account on it can invite
any other, and whoever logs in under a name is that account. The app keeps
the boundary (`server/chat.go`, `chatgate.go`; tests in `chat_test.go`).

- **Names.** A new member's chat name is `u=<user id>` (`chatLocalFor`),
  never derived from the address: an address cannot contain `=`, so no
  address leads to another member's name or to the service account's
  (`opensuite-service`). Accounts made before keep the name they had, and
  with it their rooms and history. `users.mx_local` has a unique index.
- **Startup check.** `chatSeparate` runs with the migrations: a name held by
  more than one member, or the service account's name held by a member, is
  logged (`chat: SHARED NAME: ...`, with the addresses), every holder gets a
  `u=<id>` name, and the account behind the shared name is signed out
  everywhere (`chatSettle`, retried each minute). Nobody keeps a shared
  name; to give it back to its owner, set their `mx_local` to it and
  `mx_token` to `''`, then restart. To look before deploying:
  `SELECT mx_local, group_concat(email) FROM users WHERE mx_local != ''
  GROUP BY mx_local HAVING count(*) > 1 OR mx_local = 'opensuite-service'`.
- **Invitations stay inside the organisation**, checked at both ends. nginx
  sends `createRoom` and `rooms/<id>/invite` to the app, which passes on
  only the fields the app uses and only colleagues as invitees, and refuses
  `state/m.room.member` (the app never sets membership that way). An
  invitation is accepted only when its sender is a colleague, and otherwise
  turned down: in the browser (`applySync`), with the app closed
  (`chatAccept`), and in the API (`chatRooms`). Calls the server makes to
  the engine on loopback are not filtered.
- **Names shown** come from the organisation's directory. Anyone else is
  shown as "<their name> (external)" in the app, in notifications and in
  the API, and only a colleague's meeting link rings as a call.
- **Sessions.** Tuwunel keeps every token it gave out: a new login does not
  end the earlier ones, only `logout/all` does. `chatRevoke` is called
  wherever sign-in sessions end (sign-out, a changed or reset password, a
  suspension, expiry). It is recorded in `users.mx_revoke` and retried
  until the engine confirms; an active person then gets a new session and
  their pusher back. One thing at a time changes a person's chat sessions
  (`chatTurn`), so a token is never handed out while the ones before it
  are being ended. The page that changes the password holds its chat
  requests across the change (`endingSessions` in `lib/matrix.js`); other
  open pages fetch the next token on their first 401.
- Verified on a local Tuwunel 2.0.0 (2026-12-22): JWT login for an existing
  name returns a token; a second login leaves the first token valid;
  `logout/all` ends all of them, keeps room memberships and removes
  pushers; the invite seen by the invited person and by the push gateway
  carries the inviter as `sender`.

## The public API, MCP server and agents (added 2026-11-26)

- **One table.** Every operation of `/api/v1` is an `apiOp` in `api.go` (or
  beside its area: `mailapi.go`, `calapi.go`, `chatapi.go`, `content.go`).
  The table routes the request, writes `openapi.json` and the reference
  page, and is the MCP server's tool list (`mcp.go` runs a tool by calling
  the same handler in-process through `runOp`). A new capability is one
  entry; never add a route or a tool outside it. `Write` and `Admin` are
  enforced in `permit` for HTTP and MCP alike; a handler that reuses an
  app handler must not rely on that handler's old `s.admin` wrapper.
- **Reuse.** Where the app already does the job the entry points at the
  app's handler; otherwise the API builds exactly what the app sends (mail
  as `lib/mail.js` does, events as `calendar-event.jsx` does). Mail sent by
  the API, invitations included, passes `recipientsAllowed` (`rawCalls`).
- **Credentials.** `Authorization: Bearer` works on `/api/v1` and `/mcp`
  only; with a Bearer header the cookie is ignored, so `guard` lets those
  requests through cross-site. App routes stay cookie-only. Tokens are
  SHA-256 hashes in `api_tokens`; an OAuth connection is a row there too
  (short-lived `hash`, rotating `refresh_hash`). Suspension stops tokens by
  the `status` check in `bearerUser`; removal deletes them by foreign key.
- **Agents** are `users.kind = 'agent'` with an empty `pw_hash` (never
  matches). They count towards the plan's people limit. Only agents' tokens
  can be managed by an administrator; people manage their own.
- **Content engine** (`engine.go`, `web/src/headless/`). The server still
  never parses documents: it passes snapshot and log to the app's own code
  in Node and applies the returned update through `applyUpdate` with no
  peer, so it is stored, versioned, fanned out and merged like a browser's.
  The engine is started on demand and stops after three idle minutes. Any
  logic the engine needs must live in a module the app imports too
  (`doc-format.js`, `slides-doc.js`, `sheet-data.js`, `lib/invite.js`,
  `lib/occurrences.js`); `web/scripts/check-headless.mjs` checks every op.
  The server runs the pinned Node from `install.sh` (`OS_NODE`).
- **MCP** speaks 2026-07-28 (stateless, `_meta` per request, mirrored
  headers checked, `server/discover`) and, for clients that open with
  `initialize`, 2025-11-25, 2025-06-18 and 2025-03-26. No sessions, nothing
  pushed. OAuth follows the same revision: protected resource metadata,
  RFC 8414 metadata, Client ID Metadata Documents (fetched only from public
  addresses), dynamic registration, PKCE S256 only, `iss` in the response.
- **Files over MCP**: an assistant can rarely put a whole file in a call, so
  a tool that takes one also takes it by id (`byRef` in `mcp.go`), and
  `create_upload_link` (`uploadlink.go`) makes a signed 30-minute address
  anyone can add files at, as the person who made it. nginx caps those at
  50 MB on servers whose `opensuite.conf` predates 28 December 2026.
- **Documents in mail**: an attachment is a `blobId`, a `fileId` or a
  `documentId`; the last is exported on the server (`documentToMail`, the same
  code and permission check as `export_document`) as .docx, .xlsx or .pptx
  unless `format` says otherwise. There is no PDF: the server has nothing
  that lays out pages. A message takes 20 attachments and 50 MB of files and
  documents, refused before any export where that can be known
  (`resolveAttachments`); forwarding and sending a stored draft keep what the
  message already has.
- **Connected apps** (OAuth, `Grant.Client` set) never get the operations
  marked `Admin` or `Keys` (`Grant.barred`), whoever connects: the consent
  screen asks for a person's mail, chat and files, and a text in a mail can
  try to steer the assistant. Plain API tokens keep them. Mark any new
  operation that hands out credentials `Keys`. What a steered assistant could
  still do is read, send and delete as that person; the limits are the
  assistant's own approval prompts (the tools' annotations, `noWayBack`), 200
  mails an hour, the read-only choice, and disconnecting.
- **Connecting Claude**: Your account → Connect Claude (`ConnectClaude` in
  `connect.jsx`; `/account?connect` opens on it). Its button is claude.ai's
  documented link that fills in the connector's name and address.
- **Demo reset** revokes every token and connection of the demo
  organisation's seed people and removes agents with the other members.
- **Tests**: `server/api_test.go`, `content_test.go` (needs Node and the
  web build), `groups_test.go` and `tests/e2e-api.cjs` (needs `MCP_SDK`).

## Groups: shared inboxes (added 2026-11-26)

- **In the engine** (`server/groups.go`) a group is an `x:Account` of
  `@type: Group` with its own folders; it has no credentials. Users and
  group admins are engine members (`memberGroupIds/<group>` on their own
  account): the engine then lists the group's account in their session with
  full rights, and lets them submit from its address. Viewers are not
  members; the suite shares each of the group's folders with them
  (`shareWith`, `mayReadItems` + `maySetSeen`). So the engine enforces the
  roles too; the suite never holds a credential for a group.
- **One proxy rule.** Every mail endpoint (`/api/mail/jmap`, blob, upload,
  `files/from-mail`, `files/{id}/to-mail`, and every `/api/v1/mail/*`
  operation through `mailCall`) resolves `?group=` with `mailAccount` and
  pins calls to that account. `groupCallOK` decides by role: viewers read,
  mark read (never unread: the read state is shared) and set their own read
  mark; nobody changes a group's
  folders, identity, filters or calendars, or imports into it. A group's
  standard folders are all made at creation, so nothing needs to create one.
  `shareWith` is refused from browsers for folders too (`groupwareCallOK`).
- **Senders.** The engine checks only the envelope, so `sendersAllowed`
  (in `callsAllowed`, beside `recipientsAllowed`) requires every submitted
  message's From to be the address of the mailbox it is sent from; an
  imported message (an invitation) is read back from the engine to check.
  A member's own account also lists the group's address as an identity;
  sending as the group from there is refused, so the copy lands in the
  group's Sent.
- **Who may write** is a Sieve script named `opensuite` on the group's
  account (`groupPolicy`). Mail from other providers carries the
  `Authentication-Results` header the engine adds on port 25; local
  submissions do not, and their envelope sender is the authenticated
  account's. Restricted groups discard outside mail (no backscatter) and
  reject colleagues who may not write (they get a bounce saying why). The
  allowed list is rewritten when people or members change
  (`refreshPolicies`); `policyMu` serialises writes, because the engine
  refuses overlapping edits of one script.
- **Read and replied marks** are keywords on the group's messages,
  `os-read-<member id>` and `os-replied-<member id>` (with `$answered`). The
  API reports them as `readBy` and `repliedBy`. A user could set someone
  else's mark: like the comment role, a courtesy between colleagues.
- **Addresses** of people and groups are one space (`addressTaken`).
  Reserved names (`validLocalPart`) apply on the installation's shared mail
  domain; on an organisation's own domain a group may be `support@`,
  `info@` and so on. Plans allow 5 (free) or 250 (team) groups.
- **Demo reset** deletes the demo organisation's groups and makes the
  seed's (`groups` in `demo/seed.json`), importing their mail through a
  member's account. The engine refuses to delete a group that still has
  members, so `groupDeleteMail` drops memberships in the same call.
- **Sharing with a group** (`server/shares.go`, added 2026-12-07, #16).
  `doc_group_shares` and `node_group_shares` beside the people tables; a
  `Share` is `{user}` or `{group}` with a role. Nothing is copied to the
  members: `viaGroups` is an SQL expression folded into the person's own
  share in `docRole`, `nodeRole`, `nodeTree`, `docList` and `searchDocs`,
  so access is whatever the membership is now (every group role counts).
  `writeShares` is the only writer and keeps people and groups to the
  organisation. A membership change or deletion calls `groupAccessChanged`
  with `groupDocs` (listed before a delete): open editors of those documents
  reconnect with their new role, and Files screens list again. The Share
  dialog (`ShareDialog` in `apps/docs.jsx`) completes people and groups from
  the boot object, takes the role before adding, and lists access through
  folders (`viaFolders` in `lib/files.js`); files and folders keep edit and
  view only. Checks: `TestShareWithGroup`, `tests/e2e-groups.cjs`.
- **Web**: `lib/mail.js` makes one box per mailbox (`own`, `boxFor(group)`)
  and routes pushes by account id; the old single-mailbox exports remain
  for home, calendar and search. `apps/groups.jsx` is Admin → Groups and the
  settings dialog Mail opens for group admins. `tests/e2e-groups.cjs`.

## Mail delegation (added 2026-12-22)

- A person or agent opens their mailbox to colleagues (`server/delegates.go`,
  table `mail_delegates`). A reader is exactly a group viewer of that
  mailbox: the owner's folders are shared with them in the engine
  (`shareWith`, read + mark read), `mailAccount` resolves `?group=<owner id
  or address>` to the owner's account with `Owner` set and role viewer, and
  `groupCallsOK` applies (`acct.shared()`). Mail events watch the account
  through `viewerFeeds` and re-share folders made since (`delegateSync`).
- Boot carries `delegated` (shaped like a viewed group, `person: true`;
  `myGroups` in `lib/mail.js` appends them, Mail lists them under "Shared
  with you") and `mailReaders` (admins see everyone's, others their own).
- Managed by the owner (Account → Mail access) or an organisation admin
  (Admin → People → Who can read their mail), API
  `/api/v1/people/{id}/mail-readers/{reader}`. Check: `TestMailDelegation`.

## Removing a person or agent (added 2026-12-22)

- Removal is a recorded job (`server/removal.go`, table `user_removals`),
  because a member lives in three stores. `removalBegin` is one transaction:
  the row becomes `status = 'removing'` (no sign-in, no token, on no list:
  `people()`, the plan count and sign-in all skip it), sessions, tokens,
  shares to them, group memberships and delegations go, and everything they
  owned (`nodes`, `docs`, `meetings`, `blobs`) passes to the heir, normally
  whoever removed them. What sat at the top of their files is gathered in
  one private folder of the heir's, `<name>'s files`; shares and public
  links are untouched. `removalRun` then deletes the mailbox and closes the
  chat account, each result checked, and drops the row last.
- What is still owed is on the row: `mail_id` until the mail engine confirms
  the mailbox is gone, `mx_local` until the chat engine has closed the
  account. A failure is retried by `removalLoop` (a minute, doubling to an
  hour, and everything pending at start). Admin → People shows "Still being
  removed" with the reason and "Try now" (`DELETE` again); the overview
  carries `removing`. The row keeps the address taken until the mailbox is
  confirmed deleted, so an address is never handed on with a mailbox behind
  it.
- **A mailbox is never adopted.** `mailCreateAccount` (in `server/mail.go`)
  handles the engine answering "that address exists": the row's own
  `mail_id` is re-keyed; one carried by another member or group is refused;
  one nobody carries is deleted and made anew if it holds no mail, and
  refused if it holds mail, until an operator runs
  `opensuite drop-mailbox <address>`. `mailEnsureAccount` is engine first,
  then the row, and deletes the new account again if the row cannot take it.
  Admin → People marks members who have none ("No mailbox yet", from the
  overview's `noMailbox`); the server's log says why at every try.
- `repairStranded` runs at every start: anything in those four tables whose
  owner is no member goes to the organisation's first owner (`orgHeir`), top
  level items in a folder "Recovered files". It finds nothing after the
  first run.
- The same loop makes up other engine work a failure left undone
  (`enginesOwed`): mailboxes of active members with `mail_ready = 0` (an
  agent never signs in, which is what retries for a person). Removal asks
  for the person's chat sessions to be ended the way `chatRevoke` does
  (`mx_revoke`), so `chatWatch` keeps ending them until the account is
  closed. `move-address` renames the mailbox back if the row refuses the
  new address.
- Checks: `server/removal_test.go`. Its `mailFake` answers as the engine was
  observed to (see "Engines" below).

## Organisation domains and pictures (added 2026-11-26)

- **Own domains** (`server/orgdomain.go`). With `OS_ORG_DOMAIN_SUFFIX` set,
  sign-up makes `<slug>.<suffix>` a `domains` row of `kind = 'org'`,
  `mail_ok = 1`, and the founder's address is on it. It is first in
  `mailDomainsFor` (the default for people and groups), needs no records,
  does not count against the plan's custom domains, cannot be removed, and
  reserved local parts do not apply on it. The mail engine learns it in
  `mailEnsureAccount` (created on demand only for `kind = 'org'`). Nothing
  under the suffix can be added as a custom domain. `reservedSlugs` holds
  every host name in use under the demo and production domains; add any new
  host there. Organisations made before the setting keep the shared domain;
  nothing migrates them. Without the setting sign-up is as before.
  `dev/run.sh` sets the suffix to the instance's mail domain. New
  organisations always start empty; only the demo organisation has the
  story. `tests/e2e-signup.cjs` checks sign-up.
- **DNS** (Namecheap, set 2026-11-27): `mail.opensuite.online` A to this
  box, `*.opensuite.online` MX 10 `mail.opensuite.online`, a wildcard SPF
  TXT, and `_dmarc.opensuite.online` `p=none`. No wildcard A, so organisation
  domains are mail only. The demo runs with `OS_MAIL_HOST=mail.opensuite.online`:
  the app gets its certificate over HTTP-01 and `mailSyncCert` points the engine at it, so port 25 presents it.
  Organisations made under `*.demo.opensuite.online` before the switch keep
  those domains, which reach the box through the old wildcard A record.
- **Outbound: decided 2026-12-03, do not reopen.** Inbound comes straight to
  this server. Outbound always goes through a relay (Brevo; MXroute for
  Kenton Asian, see below), never direct
  from the server's IP: a new Hetzner IP has no sending reputation and
  Microsoft in particular junks or blocks it, and nothing on our side fixes
  that. Each customer domain that sends through Brevo must be
  authenticated in Brevo (its brevo-code TXT and DKIM records), so Brevo
  signs as that domain and DMARC aligns. An unauthenticated domain gets
  Brevo's shared signature and lands in spam.
- Columns `users.example`, `orgs.example`, `mail_groups.example` and the
  table `example_items` on the demo box are left from example data, which
  was built and removed on 2026-11-26/27; nothing reads them.
- **Profile pictures** (`server/photos.go`, `Avatar` in `ui.jsx`). Stored as
  `<data>/photos/<user id>`, PNG, JPEG or WebP up to 1 MB, served only to the
  same organisation with `nosniff` and a sandbox CSP. `users.photo` is a
  version, put in the URL so the browser caches a picture for good. The
  account page crops and shrinks to 256 px JPEG before upload. The story's
  people have illustrated pictures (`web/scripts/avatars/*.svg`, drawn into
  `server/demo/*.png` by `web/scripts/demo-avatars.cjs`).

## Mail import (added 2026-12-02)

`server/mailimport.go`, UI `web/src/apps/mailimport.jsx` (Account card and
Admin → Import mail), CLI `opensuite mail-import`.

- **How it runs.** One IMAP connection per import (go-imap v2 client), batches
  of 50 messages: metadata + `HEADER.FIELDS (MESSAGE-ID)` first, then
  `BODY.PEEK[]` streamed straight into a JMAP upload, then `Email/import`
  with mailbox, keywords and `receivedAt`. Writes go to the engine as the
  engine admin (`jmapAdminUsing`) with `accountId` pinned to the destination,
  person or group. Memory stays flat (26 MB RSS importing 145 MB).
- **Resume and dedupe.** State per (import, folder, UIDVALIDITY): `last_uid`
  in `mail_import_folders`, advanced in the same transaction as the counters.
  A new UIDVALIDITY or lost state falls back to Message-ID: the destination
  folder's existing `messageId`s are read first, so only messages without a
  Message-ID can be copied twice. `UNIQUE(account, host, username)` makes a
  rerun continue the same row. Failures are rows in `mail_import_errors`;
  non-permanent ones are retried on the next run.
- **Jobs.** At most 2 run at once in the server; a 120 s heartbeat lease
  keeps the server and the CLI off the same import. The password is sealed
  with AES-GCM (`s.derive("mail-import")`, AAD = import id) and deleted when
  the job ends; a job left `queued` with a sealed password resumes after a
  restart. A refused login is never retried (providers blocklist that).
- **Who may import.** Into one's own mailbox: anyone. Into another person's
  or a group's: organisation admins and owners only. Imports started from the
  app may reach only public addresses on ports 993/143 (resolved, checked and
  dialled by IP with SNI = host name); the CLI may reach anything, and only
  it, with `--insecure-plain`, may use an unencrypted loopback connection.
- **Switching from Gmail (added 2026-12-07).** The product offer "move a
  shared free Gmail address here": make a group, import into it from
  `imap.gmail.com` with an app password, `since` a day and `follow` on.
  - Gmail is told by `X-GM-EXT-1` (`sourceHasLabels`). Its folders are
    labels over one store, so `importRun.labels`: dedupe is by Message-ID
    across the whole destination account (`seen`), a message already there
    is added to the label's folder too (`addToMailbox`, one email in several
    `mailboxIds`), and `\All` ("[Gmail]/All Mail") goes last into Archive,
    bringing only unlabelled (archived) mail. `gmailSystemFolder` maps
    "[Gmail]/…" and "[Google Mail]/…" by name when Gmail leaves them
    unmarked. Label changes made in Gmail after a message came over are not
    followed.
  - `since` (Unix day, `--since` on the CLI) searches `SINCE` per folder; the
    folder's total is then what matched.
  - `follow`: once done the job stays in the server as `following`, releases
    its slot and checks again every 2 minutes (`importFollowEvery`) with the
    sealed password kept; a failed check is shown in `error` and retried, a
    refused login ends it. Stop erases the password. It resumes after a
    restart like a queued job.
  - Kenton Asian uses it: kentonasian@gmail.com → shared@kentonasian.com,
    since 2026-06-07, following.
- **On the box:** `(set -a; . /etc/opensuite/opensuite.env; . /etc/opensuite/secrets.env; set +a; /opt/opensuite/current/bin/opensuite mail-import --to <address> --host <imap host> --user <login> --password-file <file> [--folders INBOX,Sent] [--since YYYY-MM-DD] [--dry-run])`.
  It never stores the password, prints progress every 5 s and a summary at
  the end, and shows up in the UI's list like any other import.

Engine facts found while building it (Stalwart 1.1.1, checked on the local
engine):

- `Email/import` does not deduplicate: the same blob imported twice is two
  messages. `Email/query` with a `header: ["Message-ID", …]` filter returns
  nothing, so dedupe reads `messageId` via paged `Email/query`+`Email/get`
  (500 per page, the engine's `maxObjectsInGet`).
- Uploads: `maxUploadSize` 50,000,000, `uploadQuota` 50 MB and
  `maxUploadCount` 1000 per account, kept for `uploadTtl` 1 hour. With a
  person's own credentials an import does not free the quota, so a fast
  import gets 429 after about 60 MB. The admin is exempt from both limits
  (2,162 pending uploads accepted); that is why imports upload as the admin.
  Messages over 50 MB are recorded as failed.
- Other limits: `maxMailboxes` 250 per account, `maxCallsInRequest` 16,
  `maxRequestSize` 10 MB, message size 75 MB.
- Default folders for people and groups: Inbox, Drafts, "Deleted Items"
  (trash), "Sent Items" (sent), "Junk Mail" (junk); no Archive. Imported
  folders map onto these by special-use attribute, else by name at the top
  level (`roleByName`). `Mailbox/set` create with a `#ref` parentId works.
- The engine's own IMAP refuses plain-text login (`x:Imap
  allowPlainTextAuth` false); a new `NetworkListener` needs an engine
  restart.

go-imap gotchas:

- The client blocks its reader until each fetched literal is consumed, so
  leaving a `FETCH` early deadlocks `Close`; abort with `go c.Close();
  cmd.Close()`.
- Any non-zero `ListOptions` (e.g. `ReturnSpecialUse`) needs IMAP4rev2 or
  LIST-EXTENDED, or the command fails; check caps first.
- `imapmemserver` ignores `CreateOptions.SpecialUse`, so special-use mapping
  is covered by `TestPlanFolder`, not the end-to-end test. Its server also
  announces only capabilities it knows, so the Gmail tests set
  `sourceHasLabels` and name the folders as Gmail does.

## Backups and restore (added 2026-12-22)

`deploy/BACKUP.md` is the operator's guide; `server/backup.go` has the design
in its header. What must stay true:

- **`opensuite backup` and `opensuite restore`** are subcommands that never
  start the server (`main.go` hands them to `backupCLI` first). They read
  `/etc/opensuite/backup.env` themselves, so the timer and a shell behave the
  same. `install.sh` installs `opensuite-backup.service` and `.timer` (nightly)
  in its own block.
- **A set is everything or nothing.** The database holds each mailbox's engine
  password and each chat login, so the set is the data directory, the
  secrets, and both engines' stores taken together. The engines are stopped
  first, the database is snapshotted (`VACUUM INTO`, never a file copy) while
  they are still down, and files are copied before and after the snapshot.
  `restore` refuses a set whose parts are not the ones this server has.
- **The engine stores are copied with the engine stopped**, the one way both
  projects document as safe for the pinned versions. Do not replace that with
  a copy of a running store. A later Stalwart has an online backup; using it
  means an engine upgrade.
- **Nothing writes inside a set.** Unchanged files are hard links to the
  previous set (`treeCopy`), so a file that differs is removed and created
  again, never opened for writing, and a restore copies.
- **New state under the data directory is in the backup by default**
  (`skipData` lists the few exceptions). State kept anywhere else must be
  added to `backupParts`, or it is not backed up.
- **The log epoch** (`server/epoch.go`, `kv['log-epoch']`) names the timeline
  the sync sequence numbers count on. It is the last field of the hello and
  the `X-Log-Epoch` header of `/state`; a client sends the one its copy stands
  on (`&epoch=`), and a different one gets the base again instead of a
  resume. `restore` mints a new random one (random, not a counter: two
  restores of one set start two timelines). Spreadsheets drop their device
  copy, and their unconfirmed edits are refused all at once and handed over
  as stale ones are (`reset` in `sheet-core.js`); text documents and
  presentations always merge from sequence 0, so they keep what the device
  holds. A request without the parameter (a page from before the epoch) is
  resumed as before: such a page keeps its workbook when an empty base
  arrives and would apply the log a second time.
- **The status** is `<data>/backup.json`, written by the command, served to
  operators by `GET /api/operator/backup` and shown in Admin → All
  organisations. Its `error` is a step in plain words (`stageError`): no
  engine or tool name reaches the screen.
- Checks: `server/backup_test.go` (stand-in services; the off-server test
  needs `restic` on the PATH and is skipped without it),
  `tests/backup-restore.cjs` and `tests/e2e-restore.cjs` against a
  development instance.

## Engines: facts verified on 2026-11-21

- **Stalwart 1.1.1** has no TOML and no REST admin API any more. All
  configuration is JMAP `x:<Object>/get|set|query` on `/jmap/` with capability
  `urn:stalwart:jmap`, authenticated as `STALWART_RECOVERY_ADMIN` (works in
  normal mode too). A fresh engine exposes only a setup port (8080, all
  interfaces) in recovery mode; `install.sh` firewalls it and runs
  `opensuite mail-setup`. Account id in management equals the JMAP account id.
  Creating an existing account returns `primaryKeyViolation` with the id.
  Seen on the local engine on 2026-12-22: `x:Account/set` `destroy` answers
  `destroyed: [id]`; an id it does not have comes back under `notDestroyed`
  as `notFound`; a malformed id is in neither list (so success is "the id
  is in `destroyed`", never "no error"); a group with members is
  `objectIsLinked`; destroying an account takes its mail, its shares and its
  group memberships with it; the administrator can read `Mailbox/get`
  `totalEmails` of any account; `x:Account/query` filters on `name` and
  `domainId`, not on the address.
  The browser never talks to it: `/api/mail/jmap` pins `accountId` (the
  person's own, or a group's they belong to) and allows mail methods only
  (`server/mail.go`, tested).
- **Tuwunel 2.0.0** release assets live under the tag `v2.0.0-assets`. Users
  are created by JWT login (`org.matrix.login.jwt`); nginx blocks
  `/login`, `/register`, the user directory and the public room list, and
  routes the requests that invite through the app (see "Chat: names, the
  organisation boundary, sessions").
  Membership must be loaded in full (no lazy loading) because room titles and
  direct-chat detection depend on it.
- **LiveKit** needs no Redis on one node. The browser connects to
  `wss://<host>/lk`; media uses udp/7882 and tcp/7881 directly.
- **IronCalc 0.9.1** (`@ironcalc/wasm-xlsx`), built with our fixes: the
  package is `web/engine/*.tgz`, made by `web/engine/build.sh` from the
  release and the `.patch` beside it (Excel's date locale prefixes, times to
  the right minute, typed times and dates, sums that cancel, typed blank
  cells, notes with absolute paths). Workbook bytes and diffs are the
  release's own. `tests/sheet-engine-unit.mjs` checks each fix; when a new
  release has one, drop it from the patch, and when it has all of them, go
  back to the published package. An empty send queue is 1 byte;
  `pasteCsvText` needs the selected cell inside the area;
  `web/scripts/probe-engine.mjs` records these assumptions and can be re-run
  after an upgrade.
- **Preact 11** does not add `px` to numeric inline styles; `lib/px.js`
  restores that. nginx on Ubuntu 24.04 is 1.24: `listen ... http2`, not
  `http2 on`.

## Deploys: settings, releases, rollback (added 2026-12-22)

`deploy/deploy.sh`, `deploy/install.sh`, `deploy/release.sh`,
`server/settings.go`, `server/health.go`, `tests/deploy-release.sh`.

- **Settings live on the server**, in `/etc/opensuite/opensuite.env`, and a
  deploy merges into them (`opensuite settings merge`, run by `install.sh`
  from the build it is installing). A setting changes only when its
  variable is set, and not empty, in the shell that runs `deploy.sh`; one
  that is not passed keeps its value, the optional mail-domain argument
  included. Nothing is blanked by leaving it out. To take a value away,
  name it: `OS_CLEAR=OS_DEMO,OS_DEMO_PUBLIC deploy/deploy.sh ...` (it goes
  back to its default if it has one). The merge prints each setting it
  changes (`settings: OS_SIGNUP: open -> closed`; secrets as "not shown"),
  refuses a value the shell and systemd would read differently (spaces,
  quotes, `$`; put those in a `file:` setting) and an unknown sign-up mode,
  and leaves every other line of the file alone. A value the file already
  holds is never judged again. So: a routine release passes no settings,
  and a deploy line names only what it changes. Read the output's
  `settings:` lines before walking away from a deploy.
- **Fresh install defaults**: sign-up closed, mail domain and mail host the
  web domain. The installer's own settings (`OS_WEB`, `OS_LISTEN`, the
  engines' addresses, the server's public addresses) are passed on every
  run, so they follow the script.
- **Sign-up is closed unless the installation says `open` or `code`**, in
  `install.sh` and in the server, which does not start on any other value.
  Until 2026-12-22 the default was open, and that default was the only way
  an installation got its first owner (the public sign-up page; there is no
  command or seed). Now a closed installation with no organisation takes
  one sign-up with a setup code: 20 characters derived from `OS_SECRET`
  (`signupRule` in `server/auth.go`), printed by `opensuite setup-code` and
  shown by `install.sh` at the end of a fresh install. The sign-up page
  shows its invitation-code field for it. The first organisation spends it.
- **Health**: `GET /api/health`, no sign-in, no data. 200 when the process
  serves and reads its database, 503 when it cannot. `engines` reports
  mail, chat and video separately (asked on loopback, remembered 5 s) and
  never changes the status: an engine being down must not take back a
  release of the app. `install.sh` warns when one is down.
- **Releases**: the binary, the web build and the content engine are one
  release, `/opt/opensuite/releases/<UTC time>-<hash of the build>/`, and
  `/opt/opensuite/current` points at the one in use (systemd's `ExecStart`,
  nginx's `root`, `OS_WEB`). A deploy stages the release, runs `mail-setup`
  with it, configures nginx, then switches the link in one rename, restarts
  the app and asks the health route for up to 45 s; healthy means it
  answers and, 3 s later, still does as the same process. Otherwise the
  link and the settings file go back to what they were, the app is
  restarted and checked again, the failed release is removed and the
  deploy exits non-zero. The same build deployed again makes no release
  and restarts nothing. Five releases are kept. An installation from
  before releases is adopted as `00000000-000000-adopted` on its first
  deploy and its old `bin/`, `web/`, `dist-headless/` are removed once that
  deploy is accepted.
- **Custom apps are part of the build, not of the server.** A deploy without
  `OS_CUSTOM_APPS` builds a healthy app without them; on 2027-01-02 that took
  Kenton Asian's away for 26 minutes. So `install.sh` first compares the build
  with the running release (`release_guard`) and stops, with nothing changed,
  if a custom app or a file of custom server code would be lost. It reads both
  builds themselves (`custom_list` in `deploy/custom-apps.sh`), so it works
  against any release. To remove one on purpose, name everything the refusal
  lists: `OS_REMOVE_APPS=till,till.go`. Don't judge what a release has by
  `web/assets`: it keeps earlier builds' files for 14 days.
- **Going back by hand**: `ls /opt/opensuite/releases`, then
  `ln -sfn releases/<id> /opt/opensuite/current.new && mv -T /opt/opensuite/current.new /opt/opensuite/current && systemctl restart opensuite`.
- **What a rollback does not undo.** Database migrations: `mail-setup` and
  the new binary run them before the probe, and the earlier release then
  runs on the migrated database, so a migration must leave the previous
  release working (add, do not rename or drop, in the release that first
  needs it). Engine upgrades, the Node runtime, the systemd unit and the
  nginx file are not versioned either. The mail engine's default domain
  and relay are applied again from the restored settings.
- **Downloads are pinned.** pandoc, the three engines and Node are checked
  against a SHA-256 in `install.sh` before anything is installed or
  unpacked (`fetch`), and a mismatch stops the deploy. Changing a version
  means changing its two sums (x86_64 and arm64) in the same commit: take
  them from the project's checksum file where it has one (LiveKit
  `checksums.txt`, Node `SHASUMS256.txt`, Stalwart `<asset>.sigstore.json`),
  otherwise from the asset itself and GitHub's recorded digest
  (`gh api repos/<owner>/<repo>/releases/tags/<tag> --jq '.assets[] | [.name, .digest]'`).
  `dev/mail.sh` pins the mail engine the same way.
- **Checks.** `tests/deploy-release.sh` runs the merge, staging, switch,
  probe, rollback, pruning and the adoption of an old installation against
  a scratch directory with the real binary (no root, no systemd; on macOS
  it needs GNU coreutils first in `PATH`). CI (`.github/workflows/ci.yml`)
  runs it with `go vet`, `go test ./...`, the web build, `tests/*-unit.mjs`
  and shellcheck on every push and pull request; it has no secrets and
  deploys nothing.

- **Systems: Debian 13 and Ubuntu 24.04** (2027-01-02). `install.sh` refuses
  any other before it changes anything; add one only after a real install on
  it. Both get the same engine files; what differs is nginx (1.26 and 1.24:
  the template has `http2 on;`, which the installer turns into
  `listen ... http2` for nginx before 1.25.1), restic (0.18 and 0.16) and
  what the bare system lacks, so the script checks each package it needs
  by name. `sysctl` in Debian 13 fails on a value it may not set.

## Android app

`android/` (Kotlin, no Google libraries) shows the web app in a web view and
adds notifications, sharing and calls; `android/README.md` has the build, the
release and the checks. The seams:

- `web/src/lib/android.js`: the bridge. `inApp` is true in the app; `ask()`
  sends one request to `MainActivity.bridge`. A change there needs both sides,
  and released apps stay in use: add requests, don't change what one means.
- `server/pushapp.go`: the connection notifications come over. A device is a
  `push_subs` row with an `app:` endpoint, tied to its session. `pushTo`
  serves it and browsers alike. Keep the ping under nginx's 60 s.
- `web/src/apps/share.jsx`: where something shared goes, for the app and for
  the installed web app (`share_target`).
- The package name and the signing key can never change once released. The key
  is in Keychain on the owner's Mac (`android/release.sh`).

## Test deployment

- `https://office.demo.opensuite.online` on `95.217.109.206`, now a
  dedicated box: the old k3s stack was uninstalled on 2026-12-02 (its
  volumes are kept in `/root/k3s-archive/`), so nginx owns 80/443 directly.
  Port 22 may be blocked on the owner's network; reach the box through
  `het` on Tailscale (`ssh -o ProxyCommand='ssh -W %h:%p root@100.67.188.28'`).
- An unused organisation "Kenton Asian" (`4568p3mjep`) is left there from
  a mix-up; Kenton Asian has its own installation (below).
- Deploy: `OS_OPERATORS=ops@ops.opensuite.online OS_DEMO_PUBLIC=ada OS_SIGNUP=open OS_MAIL_RELAY=file:/etc/opensuite/mail-relay OS_DEMO=file:/etc/opensuite/demo OS_ORG_DOMAIN_SUFFIX=opensuite.online OS_MAIL_HOST=mail.opensuite.online OS_WEB_ALIASES=demo.opensuite.online deploy/deploy.sh root@95.217.109.206 office.demo.opensuite.online file:/etc/opensuite/acme-email demo.opensuite.online`
  That line is the record of the settings it runs with. They live on the
  box and a deploy keeps them, so a release is the same line with no
  variables in front, and the last argument (the mail domain) may be left
  off; see "Deploys" below.
  `/etc/opensuite/demo` names "Analytical Engines" (`j7axt4urdx`) and the
  two demo passwords. ada's password is public (`OS_DEMO_PUBLIC`), so ada is
  no longer an operator and the server refuses to start if she is.
- The operator login `ops@ops.opensuite.online` is an account in its own
  organisation, not the demo's (the demo reset would remove it, and anyone
  signed in as ada could see it). Until 2026-12-07 ada was the operator, so
  the owner makes it once, before the first deploy with `OS_DEMO_PUBLIC`: open
  `https://office.demo.opensuite.online/signup`, organisation "Open Suite
  operators" with the address `ops` (giving the domain
  `ops.opensuite.online`), name "Operator", address `ops`, a long password
  kept in the handover notes. If `ops` is taken, use another name and put
  its address in `OS_OPERATORS`. Then deploy with the line above; Admin →
  All organisations (and the demo reset) are then reached as that login. The `opensuite-demo-reset` systemd timer on the box
  belonged to the old k3s stack and has nothing left to reset.
- Mail there is `@demo.opensuite.online` (the old stack's domain, whose MX,
  SPF, DKIM and DMARC already exist for Brevo). Outbound goes through Brevo
  (free plan, about 300 a day) with the login in `/etc/opensuite/mail-relay`,
  copied from the old stack's `mb-messages/messages-mta-out-relay` secret.
- Sign-up there is open, because the landing page sends the public there.
  That is safe only because free organisations cannot mail other providers
  (`recipientsAllowed` in `server/mail.go`); the demo's own organisation is on
  the team plan. Keep that check before anything else that sends mail.
- Test accounts: `ada` (owner, the public demo login shown on the sign-in
  page) and `grace.hopper`; passwords are in the handover notes, not in the
  repo. The operator is the separate `ops` login above. `opensuite move-address <old> <new>`
  moved them from `@office.demo.opensuite.online`.
- The production name `office.opensuite.online` has no DNS record yet (DNS is
  at Namecheap; no API access from here).

## Kenton Asian installation (first beta customer)

- Its own installation on `ka-server` (`46.62.226.80`, Hetzner Cloud CAX,
  arm64, 8 GB, Ubuntu 24.04), set up 2026-12-04: `office.kentonasian.com`,
  mail domain `kentonasian.com`. Changes it needs go into this project and
  are then deployed there; no fork, only settings. Reach it through `het`
  like the demo box.
- Every deploy needs its private app: `OS_CUSTOM_APPS`, a clean checkout of a
  finished commit of `/Users/g/git/kentonasian/opensuite-app` (main, never
  older than what is live). Afterwards its routes must answer 401 without a
  sign-in (404: missing) and the log must say `kenton-asian bridge: polling`.
- A release: `OS_CUSTOM_APPS=/Users/g/git/kentonasian/opensuite-app bash deploy/deploy.sh ka-server office.kentonasian.com gareth@kentonasian.com`
- Its settings, as first deployed: `OS_CUSTOM_APPS=/Users/g/git/kentonasian/opensuite-app OS_SIGNUP=closed OS_OPERATORS=gareth@kentonasian.com OS_MAIL_RELAY=file:/etc/opensuite/mail-relay OS_MAIL_RELAY_ACCOUNTS=file:/etc/opensuite/mail-relay-accounts deploy/deploy.sh ka-server office.kentonasian.com gareth@kentonasian.com kentonasian.com`
- Outbound goes through MXroute (`sunfire.mxrouting.net:587`), which already
  signs kentonasian.com (DKIM selector `x`, SPF `include:mxroute.com`).
  MXroute refuses any envelope sender or From header but the login's own
  address, so every address needs an MXroute mailbox of its own.
  `/etc/opensuite/mail-relay` holds the lines for the mailboxes made by hand
  (the first, website@, carrying anyone without one);
  `/etc/opensuite/mail-relay-accounts` holds the MXroute API key, with which
  the app makes the mailbox of every person and group added since
  (`relayaccounts.go`, passwords in the `relay_accounts` table).
- Trial (from 2026-12-04): MX still points at MXroute. The `mx-sync.timer`
  runs `/root/mx/import-all.sh` every 2 minutes, a one-way read-only copy.
- Organisation `2x74fdcpfe` (team plan): people gareth (owner), al, aldot,
  isabel, debbie; groups bookings, invoices, reports, website, hr, shared
  (kentonasian@gmail.com's mail since 2026-06-07, kept coming by a following
  import; members gareth admin, al, isabel, debbie). The mail
  list shows group names without the organisation's name in front
  (`shortName`, `lib/groups.js`); mail from a group goes out as the
  organisation's name and the group's ("Kenton Asian HR", `senderName`). A
  new MXroute mailbox has no line in `import-all.sh`, which lists them by
  hand: add it there with its `/root/mx/<address>.pw`. Their MXroute
  mail was copied in with `/root/mx/import-all.sh` (passwords in
  `/root/mx/*.pw`); re-running it copies only what is new.

## Gotchas already paid for

- Spreadsheet filters, filter views, data validation, pivot tables, clipped
  text, notes, pictures, page settings and conditional formatting live in a hidden `_meta_` sheet
  (`web/src/apps/sheet-meta.js`), as charts do in `_charts_`. Do not use the
  engine's own conditional formatting for live sheets: IronCalc 0.9's
  `addConditionalFormatting` diff reaches other people without the rule's
  format (the dxf is not in the diff), so colours vanish everywhere but on the
  author's screen. Excel export writes our rules as engine rules on a private
  copy (`sheet-xlsx.js`), where that bug does not bite.
- An Excel import never drops anything silently: `importXlsx` returns
  `skipped`, the parts with no place here in plain words, which the app shows
  and the API returns. A new gap must be counted there, and a new feature that
  reads such a part must stop counting it (`tests/sheet-xlsx-unit.mjs`).
- A formula that reads another spreadsheet (`='[Rates]Jan'!C9`) is kept as one
  that reads a hidden `_link_` sheet holding the last values of just the cells
  used (`web/src/apps/sheet-links.js`), so formulas shown or typed anywhere go
  through `shownFormula`/`typedFormula` (`Sheet.content`, not
  `getCellContent`). The server brings the values and decides what may be read
  (`server/links.go`). Never let the workbook's own data decide that, and
  never let opening a spreadsheet let anything through: an editor can plant a
  link to a colleague's private file and wait. A person lets through only the
  areas they add themselves (`Sheet.bring`, `reads` in the headless answers),
  kept in `sheet_links` and good while they can still open the source.
- The engine keeps every text ever typed and writes them all to an .xlsx;
  `forgetStrings` in `sheet-xlsx.js` empties those no cell shows.
- Many engine calls in one action go inside `together` (one recalculation):
  200 linked values took 330 ms without it and 2 with.
- Within a workbook a sheet is copied with the engine's `duplicateSheet`
  (10 ms for 2,000 rows, and an 8-byte diff); the clipboard copy in
  `sheet-copy.js` takes over 100 ms and is only for the server, which copies
  between workbooks. What is kept in the hidden sheets is copied there for
  both, so a new kind of item must work in `copySheet`.
- The engine keeps one undo step per call; `Sheet.act` counts calls through a
  proxy so Undo takes back a whole action (a sort is one paste per row).
  New read-only engine methods must match `READS` in `sheet-core.js`, or
  Undo will take back too much.

- `@preact/signals` makes a component that has hook state or reads signals
  re-render only when its props, state or signals change. A component that
  reads a mutable object at render time (the editor, the sheet controller)
  must be given a changing prop (`tick`) or it goes stale silently. The
  editor toolbar did exactly that; `tests/e2e.cjs` now checks it.
- Toolbars use `keepFocus` on mousedown so buttons never take the caret from
  the document or grid; without it fast typing after a click loses keystrokes.
- A cell edit begins on a key press but the cell editor takes focus one frame
  later; `Sheet.onKey` handles keys in that gap. Do not remove that branch.

- `apt-get install` on that box triggers needrestart, which restarted k3s.
  `install.sh` now sets `NEEDRESTART_SUSPEND=1`; keep it.
- Let's Encrypt allows 5 failed validations per host per hour. Make sure
  `/.well-known/acme-challenge/` reaches the app before restarting it on a new
  host. `install.sh` configures nginx before it starts or restarts the app
  for that reason; keep that order.
- nginx `include` globs: `opensuite-plain-*.conf` and `opensuite-tls-*.conf`
  must not match each other.
- Background test tabs never get focus; the checks use a synthetic camera and
  microphone so no real device is opened. They also slow timers to one a
  second, so effects run late: a check must not assume a shortcut is
  listening or an effect has run the instant a selector appears, and a
  screen must not rely on an effect for its first frame.
- Every stylesheet ends up loaded in the same page, so a bare class is
  global. Three screens built separately each styled `.day`, `.pick` or
  `.now` and broke one another. Prefix a screen's classes (`tg-`, `sl-`,
  `ev-`, `ct-`) and keep bare names for the shared kit in `style.css`.
- What is inside a trashed folder goes to its owner's device only (the app's
  listing, not `/api/v1`), which keeps it out of sight (`gone` in
  `lib/files.js`) so a restore shows it at once. Everyone else's device drops
  it and gets it back with the restore (a `deep` change).
- A device may hold a file or document without the folders above it (shared
  by name, or its own in someone else's folder). A change higher up must
  still reach it: `driveDelta` names such items in `gone`, and `purgeNode`
  records them one by one (`heldApart`).
- A change to a document that fails leaves the screen ahead of the server
  with no later version to correct it, so `lib/docs.js` raises `docsDoubt`
  and the drive lists again. Changes to folders and files undo exactly.
- The test browser loses its GPU after running for days (everything falls
  back to software and WebGL is off; `chrome://gpu` or a `getContext('webgl2')`
  that returns null shows it). Backgrounds cannot be checked until it is
  restarted: `launchctl kickstart -k gui/<uid>/co.ritza.agent-browser`, when
  no other tabs are open in it.
- Sign-in is limited to 10 attempts per address per 5 minutes. Running many
  checks back to back against one deployment hits it; wait, do not raise it.
- The checks remember the colleague they created per deployment in
  `tests/.state.json` (`remember()` in `tests/browser.cjs`).
- `autofocus` does nothing on forms opened after load; focus in a layout
  effect. Tiptap's `editor.getText()` throws after `destroy()`; read
  `editor.state.doc`. A numeric CSS custom property in an inline style gets
  `px` from `lib/px.js`; pass a string.
- Local development: `dev/mail.sh` then `dev/run.sh <name> <port>`. The
  service worker registers there too (`*.localhost` is a secure context);
  a rebuild reaches an open page as an update prompt.

# Open Suite

A sovereign office suite that runs on one server: mail, calendar, contacts,
chat, video meetings, files, documents, spreadsheets and presentations, with
search across all of it and an admin console, behind one sign-in, as one app. No containers, no cluster. Hosted for many organisations at once, each
with its own people, admins and (optionally) its own domain.

This is a ground-up rewrite of the earlier k3s distribution (see
`../open-suite`). That version assembled nine separately branded apps behind
Keycloak and an auth gate; its recurring problems were sign-in state drifting
between apps, other products' names and styles leaking through, and weight
(about 70 pods and 16 GB of memory for a demo). This version has one identity,
one interface and one origin, and uses about 0.5 GB.

## How it is built

```
browser ── https ──> nginx ──┬─> opensuite (Go, :8600)   identity, orgs, documents, glue
   one origin, one cookie    ├─> Tuwunel   (:8008)       chat engine   (Matrix homeserver)
                             ├─> LiveKit   (:7880)       video engine  (media on udp/7882, tcp/7881)
                             └─> /assets from disk
                 opensuite ──┴─> Stalwart  (:8446)       mail engine   (SMTP 25/465/587, IMAP 993)
```

- **One app.** `server/` is a single Go binary with a SQLite database. It owns
  accounts, organisations, sessions, documents, spreadsheets, meeting rooms,
  TLS certificates and custom domains. `web/` is one Preact single-page app
  that draws every screen from one design system (`web/src/style.css`,
  `web/src/ui.jsx`).
- **Three headless engines** do the protocol work that should not be
  rewritten: Stalwart (mail), Tuwunel (Matrix chat), LiveKit (WebRTC). Each is
  a native binary under systemd, bound to loopback. None has a user-facing
  page or a login of its own: the app vouches for people with signed
  assertions and machine credentials, so there is no single sign-on to drift.
- **Local-first.** A service worker keeps the app shell on the device; data is
  mirrored there (IndexedDB) and painted before the network answers.
  Documents are CRDTs (Yjs) edited locally and synced; spreadsheets run the
  IronCalc engine in the browser (WebAssembly, reads and writes .xlsx itself).
  The server relays and stores opaque updates (`server/docs.go`).
- **Custom domains** need no reload and no per-domain config: nginx picks the
  certificate per handshake from `certs/<server name>.crt`, and the app's own
  ACME client writes that file once the customer's DNS points here.

Measured on the test deployment (browser in South Africa, server in Finland,
`tests/perf.cjs`): return visit to a usable screen 31 ms; switching sections
20 ms; opening a document 64 ms, a spreadsheet 85 ms, a mail conversation
49 ms (medians). A first ever visit is bounded by the network (about 430 ms
at that distance, 47 KB). Memory in use for the whole suite: about 500 MB.

## Layout

| Path | What |
| --- | --- |
| `server/` | Go backend. `main.go` routes, `auth.go`, `admin.go`, `docs.go` (sync hub), `versions.go` (history), `files.go` (drive), `shares.go` (sharing with groups), `search.go` (index), `mail.go`, `delivery.go` (delivery status of sent mail), `mailimport.go` (IMAP import), `groups.go` (shared inboxes), `calendar.go`, `chat.go`, `meet.go`, `tls.go` (ACME), `web.go`, `convert.go` (pandoc), `demo.go` (daily demo reset; its story and files in `server/demo/`). The public API: `api.go` (the operation table), `mailapi.go`, `calapi.go`, `chatapi.go`, `content.go` with `engine.go` (document content), `tokens.go`, `oauth.go`, `mcp.go`, `openapi.go`, `schema.go`. |
| `web/` | Preact app. `src/lib/` data layers (`store`, `api`, `sync`, `mail`, `calendar`, `contacts`, `files`, `search`, `matrix`), `src/apps/` screens, `src/sw.js` offline shell. `src/headless/` builds the app's document code into the content engine (`dist-headless/engine.mjs`). |
| `deploy/` | `deploy.sh` (build and ship), `install.sh` (server side, idempotent), `release.sh` (releases, health probe, rollback), nginx and systemd files, `BACKUP.md` (backups and restore). |
| `dev/` | `mail.sh` (a loopback mail engine), `run.sh` (build and run a checkout locally). |
| `tests/` | `e2e.cjs` two-person end-to-end run and one `e2e-<part>.cjs` per newer part; `perf.cjs` and `perf-<part>.cjs` performance budgets; `<part>-unit.mjs` checks that need no browser; `deploy-release.sh` (settings merge, releases and rollback against a scratch directory). Backend tests are `server/*_test.go`. |
| `.github/workflows/` | `ci.yml`: `go vet`, the Go tests, the web build, the unit checks, shellcheck and `deploy-release.sh` on every push and pull request. No secrets, no deploys. |

## Develop

```sh
dev/mail.sh                    # once, in its own terminal: mail engine on 127.0.0.1:8446
dev/run.sh main 8610           # builds and serves http://main.localhost:8610
cd server && go test ./...
node --test tests/*-unit.mjs   # checks that need no browser
tests/deploy-release.sh        # settings, releases and rollback, in a scratch directory
```

`run.sh <name> <port>` gives each checkout its own data and mail domain, so
several branches can run side by side. Chat and calls need their engines,
which have no macOS build; those two screens only work on a server. Set
`OS_DEV_DIR` to choose where local data lives (default `~/.opensuite-dev`).

## Deploy

On a fresh Debian 13 or Ubuntu 24.04 server (x86_64 or arm64) with ports 80, 443, 25, 465, 587, 993,
7881/tcp and 7882/udp open, and DNS for the domain pointing at it:

```sh
deploy/deploy.sh root@server office.example.com admin@example.com
```

That builds the web app and a static Linux binary, ships them, and runs
`install.sh`, which installs nginx, pandoc, Node (for the content engine,
run on demand like pandoc) and the three engines, generates
secrets once (`/etc/opensuite/secrets.env`), configures the mail engine on
first run, and starts everything. Every download (pandoc, Node, the engines)
is checked against a SHA-256 pinned in `install.sh` and refused if it
differs. Re-running it is the release process; a service restarts only if
its binary or configuration changed.

Sign-up is closed unless you open it. On a fresh install the script ends by
printing an invitation code for `https://<domain>/signup`: it makes the
first organisation, whose creator is its owner, and works only until that
organisation exists.

Each run installs the app as a release under `/opt/opensuite/releases/`,
points `/opt/opensuite/current` at it, restarts the app and asks
`/api/health` (no sign-in, no data: 200 while the app serves and can read
its database, with the engines' reachability reported beside it). If the
app does not come up healthy, the server goes back to the release and the
settings it had, and the deploy fails. The last five releases are kept.

Settings live on the server (`/etc/opensuite/opensuite.env`). A deploy
changes a setting only when its variable is set, and not empty, in the
shell that runs `deploy.sh`, prints each one it changes, and keeps the
rest, so a release needs no settings on its line and a forgotten variable
changes nothing. The mail domain (the optional fourth argument, default the
web domain on a fresh install) is kept the same way. To take a value away,
name it in `OS_CLEAR` (`OS_CLEAR=OS_DEMO,OS_DEMO_PUBLIC deploy/deploy.sh
...`); it goes back to its default if it has one. The settings: `OS_SIGNUP`
(`open`, `code`, `closed`; default `closed`),
`OS_SIGNUP_CODE`, `OS_OPERATORS` (sign-in addresses of platform operators),
`OS_MAIL_RELAY` (`host:port:user:password` for an outbound smarthost, or
`file:/path` to read it from a file on the server; relays such as MXroute or
Gmail only send mail from their login's own address, so the file can hold one
`host:port:user:password` line per address, the first line carrying everyone
else), `OS_MAIL_RELAY_ACCOUNTS` (`mxroute:<username>:<api key>`, or
`file:/path`: the app makes the relay login of every person and group it adds,
so new groups send at once; `server/relayaccounts.go`), `OS_DEMO`
(`<org id>,<login>:<password>,...`, or `file:/path`: a public demo
organisation, put back to the example story in `server/demo/` every morning at
04:00 Berlin time and from Admin → All organisations), `OS_DEMO_PUBLIC` (one
of the demo's logins, e.g. `ada`, filled in on the sign-in page with a note
beside it saying so; the server refuses to start if it is also in
`OS_OPERATORS`, so name a separate operator), and
`OS_ORG_DOMAIN_SUFFIX` (e.g. `opensuite.online`: every new organisation gets
`<name>.opensuite.online` for its addresses; publish a wildcard MX record for
the suffix pointing at `OS_MAIL_HOST`), `OS_MAIL_HOST` (the name MX
records point at, e.g. `mail.opensuite.online`; the mail engine presents its
certificate; the web domain on a fresh install), and `OS_WEB_ALIASES` (other names whose
DNS points here, e.g. `demo.opensuite.online`: each gets a certificate and
redirects to the web domain).

For mail to be accepted by other providers, publish for the mail domain: an
MX record to the server, SPF, the DKIM keys the mail engine generated (shown
in Admin → Domains for customer domains), DMARC, and a PTR record for the
server's address.

Upgrading an installation from before 2026-12-22: on its first start the
server moves every document's snapshot into a table of its own before it
answers requests, and says so in its log (`journalctl -u opensuite`). Allow
a few seconds per gigabyte of documents (3.5 s per GB on a laptop's SSD)
and free disk space of twice the largest document, at least 32 MB; the
database file stays about the size it was. It carries on where it stopped
if interrupted. The previous build cannot serve the database afterwards, so
keep a copy of the database from before the upgrade (`opensuite.db*`, taken
while the server is stopped) until the new build is known to be good.

Check a deployment:

```sh
OS_BASE=https://office.example.com OS_E2E_USER=... OS_E2E_PASS=... node tests/e2e.cjs
OS_BASE=https://office.example.com OS_E2E_USER=... OS_E2E_PASS=... OS_E2E_COLLEAGUE_PASS=... node tests/e2e-groups.cjs
OS_BASE=https://office.example.com OS_E2E_USER=... OS_E2E_PASS=... OS_E2E_BOUNCE_TO=<an address that refuses mail> node tests/e2e-delivery.cjs
OS_BASE=https://office.example.com OS_E2E_USER=... OS_E2E_PASS=... node tests/e2e-phone.cjs
OS_BASE=https://office.example.com OS_E2E_USER=... OS_E2E_PASS=... node tests/perf.cjs
OS_BASE=https://office.example.com OS_E2E_USER=... OS_E2E_PASS=... MCP_SDK=.../node_modules/@modelcontextprotocol/sdk node tests/e2e-api.cjs
```

`e2e-api.cjs` drives the API and the MCP server (with the official MCP
client, including the OAuth flow) without a browser.

### Backups

`install.sh` also sets up a nightly backup of the whole installation (the
database, files, secrets and the mail and chat stores) to
`/var/backups/opensuite`, and `opensuite restore` brings one back. Out of the
box the backups stay on the server's own disk: **choose an off-server
destination** in `/etc/opensuite/backup.env` and keep a copy of
`/etc/opensuite/backup.key` elsewhere. [`deploy/BACKUP.md`](deploy/BACKUP.md)
has the settings, how to see that a backup ran, and the restore procedure.

## What it includes

- Organisations with owner, administrator and member roles; a free plan
  (5 people, 5 GB, 1 custom domain, 5 groups, mail only to addresses this
  installation hosts) and a larger one (250 people and groups) that can mail
  anyone, switched by the platform operator. Admins add people (temporary
  password, replaced at first sign-in), change roles, suspend, reset
  passwords and remove.
- Groups: shared inboxes with an address of their own, like sales@. Anyone
  can write to one, people outside the organisation included, unless an
  administrator limits it to the organisation or to the group's members.
  Members are people or agents, as viewers (read), users (also send and
  reply as the group) or group admins (also manage viewers and users).
  Members see each group in Mail beside their own mailbox, with unread
  counts, search, a choice of sender when writing, and who in the group has
  read and answered each conversation. Groups are listed in Contacts and
  complete in address fields. Documents, files and folders can be shared
  with a group like with a person; access follows the group's membership.
- Custom domains for the web address and for mail, verified against DNS, with
  certificates issued automatically.
- Mail: folders, conversations, search, compose with attachments, reply and
  forward, archive, star, push delivery, remote images blocked until asked.
  Every sent message shows, per recipient, whether it was delivered, is
  being retried (and when next), or was refused and why; a refusal raises a
  notice at once and leaves a non-delivery message in the Inbox.
  Attachments show as cards with previews, and a click opens one in the
  app: PDFs and pictures in the viewer, documents (.docx, .odt, .md, .txt)
  in Docs, spreadsheets (.xlsx, .ods, .csv) in Sheets and presentations
  (.pptx) in Slides, at once. Opening the same attachment again, on any
  device or by anyone in a group's mailbox, opens the same document, kept in
  a "From mail" folder. Download is the one other action.
- Mail import: copy a mailbox from another provider over IMAP (every folder,
  with read and starred marks and dates) into your own mailbox from Account
  settings, or by an administrator into any person's or group's mailbox from
  Admin. It runs in the background, survives restarts, can be stopped and
  run again to bring over only what arrived since, and never copies a message
  twice. The same job runs from the server's command line
  (`opensuite mail-import`).
- Calendar: month, week, day and agenda views, repeating events, time zones,
  several calendars, reminders, invitations by mail with one-click answers,
  colleagues' free and busy times, a meeting link on any event.
- Contacts: an address book beside the organisation's directory, vCard import
  and export, address completion in mail and invitations.
- Chat: direct and group conversations, files and images (from the device or
  from Files), unread counts, typing notices, a one-click meeting from any
  conversation.
- Meet: permanent room links, guests join with no account, screen sharing,
  background blur and virtual backgrounds computed on the person's own device.
- Files: folders, uploads, previews, trash, sharing with colleagues, with
  groups (everyone in the group, as it changes) and by public link, a
  storage quota per organisation. Documents of every kind live in the same
  folders. The Share dialog completes people and groups as you type, takes
  the role (edit, comment on text documents, view) before adding, and lists
  who has access through the folders above.
- Docs: rich-text documents with live cursors and offline editing; comments,
  suggestions (tracked changes) and version history; import and export of
  Word, OpenDocument, Markdown and plain text; print to PDF.
- Sheets: formulas, formatting, borders, merges, multiple sheets, live
  cursors, charts, version history; Excel import and export, charts
  included both ways (as Excel's own charts, their series pointing at the
  cells); OpenDocument (.ods) and CSV import.
- Slides: presentations with text, shapes and pictures, layouts and themes,
  speaker notes, a presenter view, live collaboration; PowerPoint import and
  export; print to PDF.
- Notifications: new chat messages, incoming calls (with Join and Decline)
  and new mail in the Inbox reach the device when the app is closed, on
  desktop and on phones (on iPhone and iPad once the app is added to the
  home screen). Each device turns chat, calls and mail on or off in Account
  settings, and any conversation can be muted.
- Search: one box (Ctrl/Cmd+K or "/") over people, contacts, documents and
  their contents, files, calendar, mail, chat and meetings.
- Home: today's agenda, recent documents, inbox, conversations and meeting
  rooms in one view.
- An API for everything: a versioned JSON API at `/api/v1` covering every
  part above and the administration, described by an OpenAPI 3.1 document
  (`/api/v1/openapi.json`) and a reference page (`/api/v1/reference`), and
  the same operations as an MCP server at `/mcp`, so an AI assistant can be
  connected by its address alone (OAuth 2.1). People make API tokens in
  Account settings (full access or read only); administrators add agents,
  members without a password that act only through tokens, and count
  towards the plan's people limit like anyone with a mailbox. No extra cost,
  and no limits beyond abuse protection (1,200 calls a minute per token, 200
  messages an hour per member).
- A public demo: an example organisation, put back to its story every
  morning, that anyone can open with one click (the sign-in page comes
  filled in with its login) as its owner, Admin included. The shared login cannot change
  its password, name or address, make API tokens or connect apps, and nobody
  can suspend, remove, demote or reset it; the demo organisation mails only
  addresses this installation hosts, whatever its plan. Where a control is
  unavailable the app says so in a short note.

Not included yet: wiki, payments, mail and calendar access from other apps
(IMAP is running but people have no app passwords yet), chat federation with
other Matrix servers (off by one setting), end-to-end encrypted chat, offline
editing of spreadsheets beyond the open session, shared calendars, comments
on spreadsheet cells, Excel chart kinds the app does not draw (an upload
leaves out radar, bubble and stock charts and keeps one kind of a
combination) and charts whose series skip columns (they come back with the
columns between), formatting from OpenDocument spreadsheets (their values,
text and formulas come across), tables in presentations, version history for
presentations, a comment role for files and folders (they are shared to edit
or to view), and a separate copy of the demo per visitor (visitors share one
demo organisation until the morning reset).

## Licence

GNU Affero General Public License v3.0 only (AGPL-3.0-only), see `LICENSE`.
Copyright (c) 2026 Gareth Dwyer. Anyone who runs a modified version as a
service must offer its users the source of that version. The whole history
of this repository is under these terms. Two things in the tree come from elsewhere under their
own terms: `web/public/assets/seg/selfie_multiclass_256x256.tflite` is
Google's MediaPipe model (Apache 2.0), and the engines the installer
downloads (Stalwart, Tuwunel, LiveKit) keep their own licences. The call
backgrounds in `web/public/assets/bg/` are drawn by
`web/scripts/backgrounds.cjs` and are ours.

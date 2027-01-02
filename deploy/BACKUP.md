# Backups and restore

`install.sh` sets up a backup of the whole installation every night. This is
the operator's guide: what is saved, what you must still decide, how to see
that it worked, and how to bring an installation back.

**You must choose where the backups go.** Out of the box the sets stay on the
server's own disk, which protects against a bad release or a deleted mailbox
but not against losing the server. Set `OS_BACKUP_REMOTE` (below) and keep a
copy of the key somewhere else. Admin → All organisations says "Needs
attention" until a copy has left the server.

## What a backup holds

One run writes one *set*: a directory in `/var/backups/opensuite` named after
the time it was made (UTC), holding everything the server would lose with its
disk.

| In the set | From | Captured |
| --- | --- | --- |
| `data/` | `/var/lib/opensuite` | The database as a snapshot (`VACUUM INTO`, checked with `quick_check`); uploaded files, pictures, certificates and everything else as plain files |
| `settings/` | `/etc/opensuite` | The secrets and settings, including `backup.env` and `backup.key` |
| `mail/`, `mail-settings/` | `/var/lib/stalwart`, `/etc/stalwart` | Copied while the mail engine is stopped |
| `chat/`, `chat-settings/` | `/var/lib/tuwunel`, `/etc/tuwunel` | Copied while the chat engine is stopped |
| `manifest.json` | | Written last: a directory without one is not a set |

The parts match each other. The database holds every mailbox's password and
every chat login, so it is snapshotted while both engines are still stopped,
and the files are copied before and again after the snapshot.

The mail and chat engines are stopped for the copy because that is the one way
both projects document as safe for the versions installed (see "How sure this
is"). A file that has not changed since the previous set is a hard link to it,
so the engines are down only while their changed files are copied, and seven
sets take the room of one plus the changes. The first run copies everything.
The engines are started again side by side. On a small installation the stop
and the copy take about a second; what people can notice is the mail engine's
own start, 5 to 25 seconds in the rehearsals; chat was back within a second.
While an engine is down, mail from outside waits at the sender and is retried,
and chat reconnects by itself. The video engine and the app are not stopped.

## The nightly run

`opensuite-backup.timer` starts `opensuite-backup.service` at 01:30 in the
server's time zone (a night the server was off is made up for at start). The
service runs `/opt/opensuite/current/bin/opensuite backup` as root.

```sh
systemctl start opensuite-backup          # run one now; returns when it is done
systemctl list-timers opensuite-backup.timer
```

## Settings

`/etc/opensuite/backup.env`, made once by `install.sh` and never replaced:

| Setting | Default | |
| --- | --- | --- |
| `OS_BACKUP_KEEP` | `7` | Sets kept on the server |
| `OS_BACKUP_REMOTE` | none | Where a copy of each set goes: a restic repository |
| `OS_BACKUP_REMOTE_KEEP` | `14` | Sets kept there |
| `OS_BACKUP_DIR` | `/var/backups/opensuite` | Where sets are kept on the server |
| `OS_BACKUP_KEY_FILE` | `/etc/opensuite/backup.key` | The key that encrypts what leaves the server |

The copy off the server is made with [restic](https://restic.net) (from
the system's packages; it runs only during a backup). Everything is encrypted on
the server before it leaves, and only what the destination lacks is sent. No
provider is built in. Choose one in Europe that you run or rent:

```sh
# a server reached over SSH: root's SSH key must be accepted there, and its
# host key known here (run "ssh backup@backup.example.eu" once as root)
OS_BACKUP_REMOTE=sftp:backup@backup.example.eu:/srv/backups/office

# any S3-compatible object store
OS_BACKUP_REMOTE=s3:https://s3.example.eu/bucket-name/office
AWS_ACCESS_KEY_ID=...
AWS_SECRET_ACCESS_KEY=...

# a restic REST server of your own
OS_BACKUP_REMOTE=rest:https://user:password@backup.example.eu:8000/office
```

The first run makes the repository. Then **keep two things somewhere that is
not this server**:

- `/etc/opensuite/backup.key`. Without it the copies off the server cannot be
  read by anyone. It is inside every set, so it cannot be recovered from one.
- `/etc/opensuite/backup.env`, which says where the copies are and how to
  reach them.

## Seeing that it worked

- **Admin → All organisations** (operators only) shows when the last set was
  made and its size, how many sets the server holds, when a copy last left the
  server, and the step a failed run stopped at.
- A failed run exits non-zero, so the unit is failed:
  `systemctl status opensuite-backup`, `systemctl --failed`.
- The journal has every run: `journalctl -u opensuite-backup`. A good run ends
  with `set <name> complete` and, with a destination, `is off the server`; a
  bad one with `backup failed: <step>: <reason>`.
- `/var/lib/opensuite/backup.json` is the same record for a monitoring check.

A run that fails leaves no half-written set behind, starts the engines again,
and does not touch the earlier sets.

## Restore

A restore brings back a whole set: the database, the files, the secrets and
both engines' stores together. Everything made after the set is gone. What is
on the server now is moved aside, not deleted.

```sh
/opt/opensuite/current/bin/opensuite restore --from latest          # says what it would do
/opt/opensuite/current/bin/opensuite restore --from latest --yes    # does it
```

`--from` takes `latest`, a set's name (`opensuite restore` alone lists them)
or a directory. `--remote` fetches the newest set from `OS_BACKUP_REMOTE`
first; `--remote --snapshot <id>` an older one (`restic snapshots` lists them,
with `RESTIC_REPOSITORY` and `RESTIC_PASSWORD_FILE` set).

It stops the app and the engines, moves each directory in the table above to
`<directory>.before-restore-<time>`, copies the set into place with the owners
it had (by name, so a new server's different numbers do not matter), gives the
installation a new log epoch (below) and starts everything. It refuses a set
that lacks a part this server has, because a database from one day beside an
engine store from another is what backups exist to prevent.

### The same server (a bad release, something deleted, a damaged store)

1. `opensuite restore --from latest --yes`, or name an older set.
2. Sign in and check mail, chat and a document.
3. When you are satisfied, remove what was moved aside:
   `ls -d /var/lib/*.before-restore-* /etc/*.before-restore-*`.

### A new server (the old one is gone)

1. Point the DNS names at the new server.
2. Install as for a fresh server, with the same domain:
   `deploy/deploy.sh root@new-server office.example.com admin@example.com`.
3. Put the `backup.key` and `backup.env` you kept into `/etc/opensuite/`
   (`chmod 600`), replacing the fresh ones, and make the destination reachable
   from the new server (its SSH key accepted, for an SFTP destination).
4. `/opt/opensuite/current/bin/opensuite restore --remote --yes`.
5. Run `deploy/deploy.sh` again with the settings you normally pass. The
   restored settings name the old server's address; this writes them for the
   new one and restarts what changed.
6. Sign in and check mail, chat and a document.

The secrets, the certificates and the mail signing keys come back with the
set, so sign-in sessions, API tokens and DKIM records stay valid.

### What people will notice

- Anything made after the set was taken is gone: documents, files, chat
  messages, and mail that arrived (the sending servers consider it delivered
  and will not send it again). A nightly backup means up to a day.
- Mail that was waiting to be sent when the set was taken may be sent again.
- Passwords changed and people added after the set are as they were at the
  set.
- A spreadsheet open on someone's device may hold edits from after the set.
  The server tells the page that its copy is from before a restore (the log
  epoch, `server/epoch.go`); the page drops the copy and loads the restored
  spreadsheet. Edits it had not yet sent are not added to it: the person's
  version is saved beside it as "… (my unsaved changes)".
- A text document or presentation open on a device merges what the device
  still holds back into the restored document when it is opened, so recent
  text may reappear. That is how those two kinds always sync, and nothing is
  damaged by it.
- The mail and chat screens also keep copies on each device, and those are
  not told about a restore. If one looks out of step afterwards, signing out
  and in again clears every copy on that device.
- A page still running a build from before this feature does not know about
  the epoch and resumes as before; it updates itself within minutes of the
  server coming back (the app-update prompt).

## How sure this is

- **The database.** `VACUUM INTO` is SQLite's documented way to copy a live
  write-ahead-log database in one transaction. Covered by tests and rehearsed.
- **The mail engine (Stalwart 1.1.1).** The installed version has no backup
  command (`--help` lists only `--export` and `--import`, which the project
  describes as a way to move between store types, not a backup). The
  project's FAQ says copying a running store is not a backup; stopping the
  server, copying the store's directory and starting it again is the recipe
  the project gives for this store. Later releases add an online backup; an
  upgrade would let the engine stay up.
- **The chat engine (Tuwunel 2.0.0).** Its documentation gives the offline
  backup as: stop the server and copy the whole database directory (media is
  inside it). It also describes online backups through an admin command;
  those do not include media and were not tried against this version, so they
  are not used.
- Both stores are RocksDB, which is consistent on disk once the process has
  exited. The backup waits for `systemctl stop` to return before copying.

## Rehearsing

```sh
cd server && go test -run 'TestBackup|TestRestore' .   # the logic, with stand-ins for the services
dev/run.sh main 8610                                   # a development instance, then:
node tests/backup-restore.cjs main 8610                # backup it, restore into a fresh directory, start a server on it
node tests/e2e-restore.cjs main 8610                   # with the instance stopped: what a browser's device copy does after a restore
```

`backup-restore.cjs` signs up, makes a document, a spreadsheet and a file,
takes a backup while the server runs, keeps editing, restores into a fresh
data directory, starts a second server on it and checks sign-in, both
documents, the file and the log epoch.

Both procedures above were rehearsed on 2026-12-23 with the real engines, on
two Ubuntu 24.04 systems made by `install.sh`: the nightly unit with an SFTP
destination, a restore on the same server, and a restore from the destination
on a second server whose accounts had other numbers. After each, sign-in, an
API token, a document, a spreadsheet, a file, a mail from before the backup
and a chat message from before the backup were back, what was made after the
backup was gone, and new mail and chat messages could be sent. Do the same
with your own destination before you rely on it.

A set made on one supported system restores on the other. On 2027-01-02 sets
went from Ubuntu 24.04 to a fresh Debian 13 and from Debian 13 to Ubuntu 24.04
(arm64, the same release of Open Suite on both), copied by hand and, from
Debian to Ubuntu, through restic: sign-in, a file, a document's text, a mail
and a chat message were back, and new ones could be made.

Copying a set by hand, keep the owners' numbers (`tar --numeric-owner`,
`rsync --numeric-ids`). The restore translates them by the names in the
manifest; a copy that has already done so is translated twice, and nginx, for
one, can then not read the certificates.

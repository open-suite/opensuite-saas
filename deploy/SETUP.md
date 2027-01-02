# Fresh Server Setup (Debian 13 / Ubuntu 24.04)

Open Suite is designed to run on a single native Linux server (**Debian 13** or **Ubuntu 24.04 LTS**, `x86_64` or `arm64`) with no Docker or Kubernetes. The installer stops on any other system before it changes anything.

All server-level configuration — nginx, TLS, systemd hardening, service users, pinned engine binaries, and nightly backups — is managed declaratively by [`deploy/install.sh`](install.sh) and [`deploy/nginx/opensuite.conf`](nginx/opensuite.conf). Never hand-edit `/etc/nginx/sites-enabled/opensuite` or `/etc/systemd/system/opensuite*.service`; re-running `deploy/deploy.sh` reproduces the exact configuration on any server.

## 1. Provision a server

Recommended minimum: 2 vCPU, 4 GB RAM (8 GB for busy organisations), 40+ GB SSD.

You can optionally pass [`deploy/cloud-init.yaml`](cloud-init.yaml) when creating the VM (Hetzner Cloud, DigitalOcean, Scaleway, etc.) to pre-configure:
- Base packages (`nginx`, `curl`, `ca-certificates`, `iptables`, `rsync`, `unattended-upgrades`)
- Firewall rules (ports `22`, `80`, `443`, `25`, `465`, `587`, `993`, `7881/tcp`, `7882/udp`)
- Automatic security updates

## 2. Point DNS

Create these records pointing to your server's IPv4 (and optional IPv6) address:
- `A` (and `AAAA`): `office.example.com` → `<server IP>`
- `MX`: `example.com` → `10 office.example.com` (or your `OS_MAIL_HOST`)
- `TXT` (SPF) and `_dmarc` according to your outbound mail relay (e.g. Brevo or MXroute)

## 3. Deploy with one command

From your workstation (with Go 1.23+, Node 20+, and SSH access as `root`):

```bash
deploy/deploy.sh root@<server-ip> office.example.com admin@example.com example.com
```

On a fresh install:
1. Sign-up defaults to `closed`. At the end of the run, `install.sh` prints a one-time **setup code** for creating the first organisation at `https://office.example.com/signup`.
2. Let's Encrypt automatically issues TLS certificates over HTTP-01 as soon as DNS points at the server.
3. Nightly encrypted backups are installed via `opensuite-backup.timer` (see [`deploy/BACKUP.md`](BACKUP.md)).

## 4. Server-level security controls applied automatically

Every fresh install and upgrade applies the following hardening automatically:

- **Process isolation:** `opensuite` (app), `opensuite-video` (LiveKit), `stalwart` (mail), and `tuwunel` (chat) each run under their own dedicated unprivileged system user with `NoNewPrivileges=true`, `ProtectSystem=full`, `ProtectHome=true`, `PrivateTmp=true`, `PrivateDevices=true`, `ProtectKernelTunables=true`, `ProtectKernelModules=true`, `ProtectControlGroups=true`, `LockPersonality=true`, and `RestrictSUIDSGID=true`.
- **Loopback-only engines:** Stalwart (`127.0.0.1:8446`), Tuwunel (`127.0.0.1:8008`), LiveKit (`127.0.0.1:7880`), and the Open Suite app (`127.0.0.1:8600`) bind only to loopback.
- **Nginx hardening (`deploy/nginx/opensuite.conf`):**
  - `server_tokens off`, `ssl_session_tickets off` (preserving Forward Secrecy), TLS 1.2/1.3 only.
  - `Strict-Transport-Security`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: SAMEORIGIN`, and `Referrer-Policy: same-origin` on all responses including `/assets/`.
  - Internal loopback LiveKit webhook (`/api/meet/events`) explicitly returns `404` from outside.
  - Matrix `createRoom` and `invite` endpoints (with or without trailing slash) are routed through `opensuite_app` (`server/chatgate.go`) to enforce organisation boundaries; `user_directory`, `publicRooms`, `register`, `login`, and `state/m.room.member` return `403`.
  - All proxy locations explicitly set `Host`, `X-Real-IP`, `X-Forwarded-For`, and `X-Forwarded-Proto`.
- **Supply chain & deploy safety (`deploy/install.sh`, `deploy/deploy.sh`):**
  - Every external binary (Pandoc, Tuwunel, LiveKit, Stalwart, Node) is downloaded into a root-only `0700` `mktemp -d` directory and verified against a hardcoded SHA-256 checksum before installation.
  - `flock` prevents overlapping deploys; Node upgrades swap atomically via symlink; Stalwart first-time setup firewalls port `8080` on both IPv4 and IPv6 with automatic `EXIT`-trap cleanup.
  - `deploy/deploy.sh` runs `npm ci` before building the web bundle.
  - Failed releases automatically roll back to the previous release and settings (`deploy/release.sh`).

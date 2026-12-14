# Orca Web on Cloudflare Pages

This repository builds a static Orca PWA. The browser pairs directly with
one Orca runtime over WSS. Pages serves files only. It needs no runtime
address, pairing token, tunnel, Worker or API proxy.

## Connect GitHub once

In Cloudflare **Workers & Pages → Create application**, follow **Continue to
Pages** (or **Get started** next to Pages), then **Import an existing Git
repository**. Authorize GitHub for `rasyidrafi/orca-deployment`.

| Pages setting | Value |
| --- | --- |
| Production branch | `master` |
| Framework preset | None |
| Root directory | Leave blank (repository root) |
| Build command | `bash scripts/build.sh` |
| Build output directory | `dist` |
| Build image | v3 |
| Environment variable | `PNPM_VERSION=12.18.0` |
| Environment variable | `SKIP_DEPENDENCY_INSTALL=1` |

The root `.node-version` pins Node 24. Apply the variables to preview builds
too if enabled. The script installs the pinned workspace itself. Pages
publishes on pushes to master. See [Pages Git integration](https://developers.cloudflare.com/pages/get-started/git-integration/).

## Orca Connect

Use [the production client](https://orca.r45.qzz.io/) for Google sign-in.
Sign-in pairs the browser with all linked machines concurrently. Open Settings → Remote Orca Servers
to see the paired hosts or sign out. Manual pairing is also available.
Browser sessions expire after 90 days of inactivity. Opening the workspace
renews the relay and linked machine cookies. An active tab also renews them
on interaction once a day. The relay stores session hashes in PostgreSQL.
Each gateway stores keyed hashes and device IDs in
`~/.config/orca-connect/sessions.sqlite`. Keep that file across upgrades.
Pairing tickets still expire in 60 seconds.

The pages.dev preview doesn't have production CORS access.

The independent relay at `orca-relay.r45.qzz.io` runs on Bull. From
`connect/server`, run `docker compose up -d --build` to deploy changes.
Keep the three environment files private. `postgres.env` sets POSTGRES_USER
and POSTGRES_PASSWORD. `tunnel.env` supplies TUNNEL_TOKEN for the relay
ingress targeting `http://relay:8080`. `server.env` supplies DATABASE_URL,
WEB_ORIGIN, CONNECT_ORIGIN, OWNER_ID, CLIENT_ID, CLIENT_SECRET, CLI_CLIENT_ID,
CLERK_SECRET_KEY, CLERK_PUBLISHABLE_KEY, CLOUDFLARE_API_TOKEN,
CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_ZONE_ID and BASE_DOMAIN. The owner is
the live Clerk subject. The web callback path is `/callback`. The CLI
uses a separate public OAuth application with device authorization enabled.

### Link a Linux machine

Use the [Linux release](https://github.com/rasyidrafi/orca-deployment/releases/latest)
on a fresh VPS with systemd, glibc 2.28+, Bash, curl, tar, gzip and sha256sum.
Run as your normal SSH user. The installer selects AMD64 or ARM64 and checks
the download against the SHA-256 digest embedded in the release installer.

```bash
curl -fsSL https://github.com/rasyidrafi/orca-deployment/releases/latest/download/install.sh | bash && ~/.local/bin/orca-connect
```

Approve the displayed device code with the configured owner account and
refresh [Orca Web](https://orca.r45.qzz.io/). Machines appear in Orca's
registry. The T3 Code registry is separate. The server runs with your Linux
user's permissions. Install Git and any coding agents you need on the VPS.

The package includes the matching official Orca server, its Node runtime,
cloudflared and the gateway. It creates three systemd user services and tries
to enable lingering for startup at boot. If your host requires administrator
approval, run `sudo loginctl enable-linger "$USER"`. No inbound firewall rules
are needed. Ports 6768 and 6770 must be free on loopback.

Add `~/.local/bin` to PATH for short commands. Use `orca-connect status`,
`logs`, `start`, `stop`, `restart` or `unlink`. Reinstall and run
`orca-connect restart` to load a newer bundle. Machine identity and project
data live outside the versioned install. The installer preserves existing
`orca` and `orca-ide` commands and refuses to replace a legacy connector.
The bundled CLI always lives at
`~/.local/share/orca-connect/current/server/bin/orca-ide`.

### Build the Linux release

Update the version and pinned upstream asset digests in
`connect/release/build.sh`, then run the following from the repository root
on Linux AMD64. Publish the four files from `dist/connect-release` under
the corresponding `v<version>` tag. The source installer is a template.

```bash
connect/release/build.sh
docker run --rm --network none -e HOME=/tmp/orca-test \
  -v "$PWD/dist/connect-release:/release:ro" \
  -v "$PWD/connect/release/smoke.sh:/smoke:ro" debian:bookworm-slim bash /smoke
```

### Manual setup from source

Install Node 24+, cloudflared and the matching Orca server package. Run
`orca-ide serve --supervise --no-pairing --bind 127.0.0.1 --port 6768 --refuse-public`
under a service manager. With ~/.local/bin on PATH, run the following from the repo.

```sh
./connect/agent/install.sh
orca-connect login
orca-connect link
```

The CLI creates a persistent environment ID and stores credentials under
`~/.config/orca-connect`. Link provisions the managed tunnel and DNS and
starts two systemd user services. The authenticated gateway listens on
127.0.0.1 port 6770. Set ORCA_ENDPOINT before linking for a different
loopback WebSocket port. The browser connects directly to the machine's
generated hostname. Run `orca-connect unlink` to remove that allocation.

## Build and update

Run `./scripts/build.sh` with Git, Bash, tar, Python 3 and the Node/pnpm
versions above. With mise installed, run
`mise exec node@24 pnpm@12.18.0 -- ./scripts/build.sh`.
The initial Git checkout skips Orca. The build explicitly fetches the pinned
submodule at depth one, exports its source to
`.build/orca`, applies the source patches, installs locked dependencies and
runs upstream `pnpm run build:web`. Only the finished `dist/` is published.
It includes the upstream license, PWA metadata, overlay styles, Pages
redirects and cache rules. The legacy Python proxy is not used.

To upgrade, fetch the matching runtime tag inside `orca`, check it out
detached, then `git add orca` **before** building. The script uses the
submodule revision in the Git index. A patch conflict stops the build.
Check pairing, session history, New Bot and both sidebar states in the
installed PWA before pushing. The runtime is upgraded separately.

The web patches keep the paired server's internal local route for bot
imports, remove duplicate desktop host choices and skip a desktop-only
Linear listener. Chat preferences retain upstream behavior. The client
needs no connection to open its pairing screen. Terminals, agents, files
and Git require the paired machine.

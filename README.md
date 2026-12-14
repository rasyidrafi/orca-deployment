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

Test the pages.dev URL first. It has its own browser storage, so a new
pairing there is expected. Keep your device connected to Tailscale and use
the runtime's private WSS pairing link. For cutover, add the original
hostname under Pages Custom domains and replace its old tunnel route.
Keep the private runtime and Tailscale Serve running. Reusing the original
HTTPS origin lets the browser reuse its existing pairing.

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

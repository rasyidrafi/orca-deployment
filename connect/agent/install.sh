#!/usr/bin/env bash
set -euo pipefail
if (( $# > 1 )) || [[ $# == 1 && $1 != --auto-approve ]]; then
  echo 'Usage: install.sh [--auto-approve]' >&2
  exit 1
fi
here=$(cd "$(dirname "$0")" && pwd)
units="$HOME/.config/systemd/user"
mkdir -p "$units" "$HOME/.local/bin"
node=$(command -v node)
tunnel=$(command -v cloudflared)
cat >"$HOME/.local/bin/orca-connect" <<SCRIPT
#!/usr/bin/env bash
set -e
if [[ \$1 == unlink ]]; then systemctl --user stop orca-connect-tunnel; fi
"$node" "$here/cli.mjs" "\$@"
case \$1 in
 link) systemctl --user enable orca-connect orca-connect-tunnel; systemctl --user restart orca-connect orca-connect-tunnel ;;
 unlink) systemctl --user disable --now orca-connect orca-connect-tunnel ;;
esac
SCRIPT
chmod 755 "$HOME/.local/bin/orca-connect"
cat >"$units/orca-connect.service" <<UNIT
[Unit]
Description=Orca authenticated machine gateway
After=orca-serve.service
[Service]
EnvironmentFile=%h/.config/orca-connect/agent.env
ExecStart="$node" "$here/server.mjs"
Restart=on-failure
RestartSec=5
[Install]
WantedBy=default.target
UNIT
cat >"$units/orca-connect-tunnel.service" <<UNIT
[Unit]
Description=Orca managed endpoint
After=orca-connect.service
[Service]
ExecStart="$tunnel" tunnel --no-autoupdate run --token-file %h/.config/orca-connect/tunnel
Restart=on-failure
RestartSec=5
[Install]
WantedBy=default.target
UNIT
systemctl --user daemon-reload

if [[ ${1:-} == --auto-approve ]]; then
  if [[ ! -s "$HOME/.config/orca-connect/agent.env" ]]; then
    "$node" "$here/cli.mjs" connect
  fi
  systemctl --user enable --now orca-connect orca-connect-tunnel
  systemctl --user restart orca-connect
  "$HOME/.local/bin/orca-connect" auto-approve on
fi

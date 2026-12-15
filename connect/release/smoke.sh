#!/usr/bin/env bash
# Run inside a clean, network-isolated container. Never use the host's user manager.
set -euo pipefail
[[ -f /.dockerenv && $HOME == /tmp/orca-test ]] || exit 2
mkdir -p "$HOME/.local/bin"
export PATH="$HOME/.local/bin:/usr/bin:/bin"
export ORCA_CONNECT_ARCHIVE=/release/orca-connect-linux-amd64.tar.gz
bash /release/install.sh
orca-connect --version
orca --help >/dev/null
orca-ide --help >/dev/null
app=$HOME/.local/share/orca-connect/current
cat > /tmp/mock.mjs <<'JS'
const network = globalThis.fetch
globalThis.fetch = async (url, options) => {
  const issuer = 'https://clerk.t3.r45.qzz.io'
  const origin = 'https://prod-0123456789abcdef.r45.qzz.io'
  switch (new URL(url).pathname) {
    case '/.well-known/openid-configuration': return Response.json({issuer, device_authorization_endpoint:issuer+'/device', token_endpoint:issuer+'/token'})
    case '/device': return Response.json({user_code:'demo', device_code:'test', verification_uri:issuer, expires_in:30, interval:1})
    case '/token': return Response.json({access_token:'test', expires_in:300})
    case '/link': return Response.json({id:JSON.parse(options.body).id, origin, secret:'test', tunnelToken:'test'})
    case '/session': return network('http://127.0.0.1:6770/session',options)
    case '/peers': {
      const {id,action,target} = JSON.parse(options.body)
      if (action !== 'auto-approve' || target !== 'on') throw Error('Unexpected policy')
      return Response.json([{id,name:'test',online:true,auto_approve:true}])
    }
    case '/unlink': return Response.json({ok:true})
    default: throw Error('Unexpected request')
  }
}
JS
cat > "$HOME/.local/bin/systemctl" <<'SH'
#!/bin/bash
set -eu
case "$2" in
 is-active) exit 3 ;;
 enable)
   app=$HOME/.local/share/orca-connect/current
   unset NODE_OPTIONS
   set -a
   source "$HOME/.config/orca-connect/agent.env"
   set +a
   "$app/server/bin/orca-ide" serve --supervise --no-pairing --port 6768 --bind 127.0.0.1 --refuse-public &
   "$app/node" "$app/server.mjs" &
   ;;
esac
SH
printf '#!/bin/sh\necho yes\n' > "$HOME/.local/bin/loginctl"
chmod +x "$HOME/.local/bin/"{systemctl,loginctl}
export NODE_OPTIONS=--import=/tmp/mock.mjs
bash /release/install.sh --auto-approve > /tmp/setup.log
grep -q "Auto-approve: on" /tmp/setup.log
NODE_OPTIONS='' "$app/node" --input-type=module <<'JS'
import {createHmac, randomUUID} from 'node:crypto'
import {readFileSync} from 'node:fs'
import assert from 'node:assert/strict'
const id = readFileSync(process.env.HOME+'/.config/orca-connect/id','utf8').trim()
const payload = Buffer.from(JSON.stringify({id, nonce:randomUUID(),exp:Math.floor(Date.now()/1000)+60})).toString('base64url')
const ticket = payload+'.'+createHmac('sha256','test').update(payload).digest('base64url')
const base='http://127.0.0.1:6770'
const headers={Origin:'https://orca.r45.qzz.io'}
const pair=()=>fetch(base+'/pair',{method:'POST',headers,body:JSON.stringify({ticket})})
const result=await pair()
assert.equal(result.status,200)
assert.ok((await result.json()).pairingUrl.startsWith('orca://pair'))
headers.Cookie=result.headers.get('set-cookie').split(';')[0]
assert.equal((await pair()).status,401)
assert.equal((await fetch(base+'/session',{headers})).status,200)
assert.equal((await fetch(base+'/logout',{method:'POST',headers})).status,200)
assert.equal((await fetch(base+'/session',{headers})).status,401)
console.log('Pairing, replay rejection and logout passed')
JS
test -s "$HOME/.config/orca-connect/agent.env"
test -s "$HOME/.config/orca-connect/sessions.sqlite"
test -s "$HOME/.config/systemd/user/orca-connect-server.service"
cp "$HOME/.config/orca-connect/id" /tmp/original
bash /release/install.sh
cmp /tmp/original "$HOME/.config/orca-connect/id"
orca-connect unlink
test ! -f "$HOME/.config/orca-connect/agent.env"
test ! -f "$HOME/.config/orca-connect/tunnel"

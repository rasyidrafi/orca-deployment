import http from 'node:http'
import https from 'node:https'
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { registry } from './registry.mjs'

const { MACHINE_ID, ORCA_CLI } = process.env
const port = 6771
const ttl = 45000
const hash = key => createHash('sha256').update(key).digest('hex')
const peers = new Map()
const seen = new Map()
const authorized = p => p && peers.get(p.id) === p && Date.now() < p.until

function signature(p, from, to, action, time, nonce) {
  return createHmac('sha256', p.credential).update([from,to,action,time,nonce].join(':')).digest()
}
function proof(p, action) {
  const time = Date.now(), nonce = randomUUID()
  return [MACHINE_ID,time,nonce,signature(p,MACHINE_ID,p.id,action,time,nonce).toString('base64url')].join('.')
}
function authenticate(req, action) {
  if (req.headers.origin) return
  const [id,time,nonce,mac] = (req.headers['x-orca-peer'] || '').split('.')
  const p = peers.get(id)
  if (!authorized(p) || !mac || !/^\d{13}$/.test(time) || Math.abs(Date.now()-Number(time)) > 30000 || seen.has(nonce)) return
  const bytes = Buffer.from(mac, 'base64url')
  if (bytes.length !== 32 || !timingSafeEqual(bytes, signature(p,id,MACHINE_ID,action,time,nonce))) return
  seen.set(nonce, Date.now()+61000)
  return p
}
function track(p, socket) {
  p.sockets.add(socket)
  socket.on('error', () => socket.destroy())
  socket.once('close', () => p.sockets.delete(socket))
}
function disconnect(p) {
  peers.delete(p.id)
  for (const socket of p.sockets) socket.destroy()
}

// Forward only WebSocket handshake fields. Never forward a browser cookie, Origin or proxy metadata.
function bridge(req, socket, head, p, endpoint, outgoing) {
  if (!authorized(p) || req.headers.upgrade?.toLowerCase() !== 'websocket') return socket.destroy()
  track(p,socket)
  const headers = { Connection:'Upgrade', Upgrade:'websocket' }
  for (const name of ['sec-websocket-key','sec-websocket-version','sec-websocket-protocol','sec-websocket-extensions']) {
    if (req.headers[name]) headers[name] = req.headers[name]
  }
  if (outgoing) headers['x-orca-peer'] = proof(p,'socket')
  const proxy = (outgoing ? https : http).request(endpoint, {headers, agent:false})
  proxy.setTimeout(12000, () => proxy.destroy())
  socket.once('close', () => proxy.destroy())
  proxy.on('error', () => socket.destroy())
  proxy.on('response', res => { res.resume(); socket.destroy() })
  proxy.on('upgrade', (res, remote, extra) => {
    if (!authorized(p) || socket.destroyed) { remote.destroy(); socket.destroy(); return }
    remote.setTimeout(0)
    socket.write('HTTP/1.1 101 Switching Protocols\r\n')
    for (const name of ['upgrade','connection','sec-websocket-accept','sec-websocket-protocol','sec-websocket-extensions']) {
      if (res.headers[name]) socket.write(name+': '+res.headers[name]+'\r\n')
    }
    socket.write('\r\n')
    if (head.length) remote.write(head)
    if (extra.length) socket.write(extra)
    remote.on('error', () => socket.destroy())
    remote.once('close', () => socket.destroy())
    socket.once('close', () => remote.destroy())
    remote.pipe(socket).pipe(remote)
  })
  proxy.end()
}

export function startPeers({db, run, upstream, reply, revokeDevice, issuePairing}) {
  db.exec(`CREATE TABLE IF NOT EXISTS remote_hosts (id TEXT PRIMARY KEY, env TEXT, name TEXT, epoch TEXT);
    CREATE TABLE IF NOT EXISTS incoming_hosts (id TEXT PRIMARY KEY, device TEXT, epoch TEXT)`)
  const cli = async (args, input) => {
    const options = {timeout:20000, maxBuffer:1024*1024}
    if (input) options.env = { ...process.env, NODE_OPTIONS: '--require "' + fileURLToPath(new URL('pair-input.cjs',import.meta.url)) + '"' }
    const pending = run(ORCA_CLI,[...args,'--json'],options)
    if (input) {
      pending.child.stdin.on('error', () => {})
      pending.child.stdin.end(input)
    }
    return JSON.parse((await pending).stdout).result
  }
  const local = http.createServer((req,res) => reply(res,404))
  local.on('upgrade', (req,socket,head) => {
    const id = req.url.split('?')[0].slice(1)
    const p = peers.get(id)
    if (!p || req.headers.origin || req.headers.host !== '127.0.0.1:'+port) return socket.destroy()
    bridge(req,socket,head,p,p.origin+'/peer/socket',true)
  })
  local.listen(port,'127.0.0.1')

  async function reconcile() {
    const saved = db.prepare('SELECT * FROM remote_hosts').all()
    const active = [...peers.values()]
    if (!saved.length && !active.length) return
    const environments = (await cli(['environment','list'])).environments
    const byId = new Map(environments.map(e => [e.id,e]))
    for (const row of saved) {
      const p = peers.get(row.id)
      if (byId.has(row.env) && p?.epoch === row.epoch && row.name === p.label) {
        if (!p.online || Date.now() < p.nextCheck) continue
        p.nextCheck = Date.now()+300000
        try {
          await cli(['host','name','--environment',row.env])
          continue
        } catch (error) {
          if (!/unauthorized|pairing_code_refused|pairing_revoked/i.test(error.stdout + error.stderr)) continue
        }
      }
      if (byId.has(row.env)) await cli(['environment','rm','--environment',row.env])
      db.prepare('DELETE FROM remote_hosts WHERE id=?').run(row.id)
    }
    for (const p of active) {
      if (!authorized(p) || !p.online || db.prepare('SELECT 1 FROM remote_hosts WHERE id=?').get(p.id)) continue
      try {
        const response = await fetch(p.origin+'/peer/pair', {method:'POST',redirect:'error',signal:AbortSignal.timeout(18000),
          headers:{'x-orca-peer':proof(p,'pair')}})
        if (!response.ok || !authorized(p)) {console.warn('pair status',response.status); continue}
        const {pairingUrl} = await response.json()
        const offer = JSON.parse(Buffer.from(new URL(pairingUrl).searchParams.get('code'),'base64url'))
        offer.endpoint = 'ws://127.0.0.1:'+port+'/'+p.id
        delete offer.relay
        const code = 'orca://pair?code='+Buffer.from(JSON.stringify(offer)).toString('base64url')
        const {environment} = await cli(['environment','add','--name',p.label,'--pairing-code','stdin'],code)
        db.prepare('INSERT OR REPLACE INTO remote_hosts VALUES (?,?,?,?)').run(p.id,environment.id,p.label,p.epoch)
        await cli(['host','name','--environment',environment.id])
        p.nextCheck = Date.now()+300000
      } catch (err) {
        console.warn('Peer pairing failed; retrying',p.id,err.code,err.cause?.code)
        const row = db.prepare('SELECT env FROM remote_hosts WHERE id=?').get(p.id)
        if (row) db.prepare("UPDATE remote_hosts SET epoch='' WHERE id=?").run(p.id)
      }
    }
  }
  let busy = false, syncing = false
  function maintain() {
    if (busy) return
    busy = true
    reconcile().catch(() => console.warn('Could not synchronize Orca environments')).finally(() => { busy=false })
  }
  async function sync() {
    if (syncing) return
    syncing = true
    try {
      let rows
      try { rows = await registry(process.env,'heartbeat') }
      catch (err) {
        if (err.status !== 401) return
        rows = []
      }
      const approved = new Map()
      for (const row of rows) {
        if (!row.credential || row.id === MACHINE_ID || !/^https:\/\/prod-[a-f0-9]{16}\.r45\.qzz\.io$/.test(row.origin)) continue
        approved.set(row.id, row)
      }
      for (const p of peers.values()) if (approved.get(p.id)?.credential !== p.credential) disconnect(p)
      for (const row of approved.values()) {
        const label = 'connect-'+row.name.replace(/[^a-zA-Z0-9_.-]/g,'-').slice(0,40)+'-'+row.id.slice(0,8)
        const p = peers.get(row.id) || {sockets:new Set()}
        if (!p.online) p.nextCheck = 0
        peers.set(row.id,Object.assign(p,row,{label,epoch:hash(row.credential),until:Date.now()+ttl}))
      }
      for (const row of db.prepare('SELECT * FROM incoming_hosts').all()) {
        if (peers.get(row.id)?.epoch !== row.epoch) {
          void revokeDevice(row.device)
          db.prepare('DELETE FROM incoming_hosts WHERE id=?').run(row.id)
        }
      }
      maintain()
    } finally { syncing=false }
  }
  const refresh = () => sync().catch(() => console.warn('Registry synchronization failed'))
  refresh()
  setInterval(refresh,12000).unref()
  process.on('SIGUSR2', refresh)
  setInterval(() => {
    for (const p of peers.values()) if (!authorized(p)) disconnect(p)
    for (const [key,until] of seen) if (until < Date.now()) seen.delete(key)
  },1000).unref()

  let pairing = false
  return {
    upgrade(req,socket,head) {
      bridge(req,socket,head,authenticate(req,'socket'),upstream.href.replace(/^ws:/,'http:'),false)
    },
    async pair(req,res) {
      const p = authenticate(req,'pair')
      if (!p) return reply(res,403)
      if (pairing) return reply(res,409)
      pairing = true
      try {
        const result = await issuePairing()
        if (!result) return reply(res,409)
        if (!authorized(p)) { await revokeDevice(result.deviceId); return reply(res,403) }
        const old = db.prepare('SELECT device FROM incoming_hosts WHERE id=?').get(p.id)
        if (old && old.device !== result.deviceId) void revokeDevice(old.device)
        db.prepare('INSERT OR REPLACE INTO incoming_hosts VALUES (?,?,?)').run(p.id,result.deviceId,p.epoch)
        return reply(res,200,{pairingUrl:result.pairingUrl})
      } catch { return reply(res,502) }
      finally { pairing=false }
    }
  }
}

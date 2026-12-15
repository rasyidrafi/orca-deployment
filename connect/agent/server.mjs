import { startPeers } from './peers.mjs'
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import http from 'node:http'
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)
const { MACHINE_ID, MACHINE_SECRET, ORCA_CLI, ORCA_ENDPOINT = 'ws://127.0.0.1:6768', MACHINE_ORIGIN, WEB_ORIGIN } = process.env
if (![MACHINE_ID, MACHINE_SECRET, ORCA_CLI, MACHINE_ORIGIN, WEB_ORIGIN].every(Boolean)) throw Error('Missing required agent environment')
const machine = new URL(MACHINE_ORIGIN)
const web = new URL(WEB_ORIGIN)
const upstream = new URL(ORCA_ENDPOINT)
if (machine.origin !== MACHINE_ORIGIN || machine.protocol !== 'https:' || web.origin !== WEB_ORIGIN || web.protocol !== 'https:' || upstream.protocol !== 'ws:' || upstream.hostname !== '127.0.0.1') throw Error('Invalid origin or loopback endpoint')
const sessionAge = 90 * 24 * 60 * 60
const digest = token => createHmac('sha256', MACHINE_SECRET).update(token).digest('hex')
process.umask(0o077)
const dir = join(homedir(), '.config', 'orca-connect')
mkdirSync(dir, { recursive: true, mode: 0o700 })
const db = new DatabaseSync(join(dir, 'sessions.sqlite'))
db.exec('CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, deviceId TEXT UNIQUE NOT NULL, expires INTEGER NOT NULL)')
const sessions = new Map(db.prepare('SELECT * FROM sessions').all().map(row => [
  row.hash, { ...row, sockets: new Set() }
]))
function forget(s) {
  db.prepare('DELETE FROM sessions WHERE hash = ?').run(s.hash)
  sessions.delete(s.hash)
  for (const socket of s.sockets) socket.destroy()
}
const used = new Map()
const cookieName = '__Host-orca-connect'
const cookie = (value, age) => `${cookieName}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${age}`
const reply = (res, status, body = {}) => { res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body)) }
function session(req, renewResponse) {
  const match = (req.headers.cookie || '').split(';').map(x => x.trim()).find(x => x.startsWith(`${cookieName}=`))
  const token = match?.slice(cookieName.length + 1)
  if (!token) return null
  const value = sessions.get(digest(token))
  if (!value || value.expires <= Date.now()) return null
  if (renewResponse) {
    const expires = Date.now() + sessionAge * 1000
    db.prepare('UPDATE sessions SET expires = ? WHERE hash = ?').run(expires, value.hash)
    value.expires = expires
    renewResponse.setHeader('Set-Cookie', cookie(token, sessionAge))
  }
  return value
}
function verify(ticket) {
  if (typeof ticket !== 'string' || ticket.length > 4096) return false
  const parts = ticket.split('.')
  if (parts.length !== 2 || !parts.every(p => /^[A-Za-z0-9_-]+$/.test(p))) return false
  const mac = createHmac('sha256', MACHINE_SECRET).update(parts[0]).digest()
  const given = Buffer.from(parts[1], 'base64url')
  if (given.length !== mac.length || !timingSafeEqual(given, mac)) return false
  let data
  try { data = JSON.parse(Buffer.from(parts[0], 'base64url').toString()) } catch { return false }
  const now = Math.floor(Date.now() / 1000)
  for (const [nonce, exp] of used) if (exp <= now) used.delete(nonce)
  if (data?.id !== MACHINE_ID || !Number.isInteger(data.exp) || data.exp <= now || data.exp > now + 60 || typeof data.nonce !== 'string' || !data.nonce || used.has(data.nonce)) return false
  used.set(data.nonce, data.exp)
  return true
}
db.exec('CREATE TABLE IF NOT EXISTS revocations (device TEXT PRIMARY KEY)')
const revoking = new Set()
async function revokeDevice(deviceId) {
  db.prepare('INSERT OR IGNORE INTO revocations VALUES (?)').run(deviceId)
  if (revoking.has(deviceId)) return false
  revoking.add(deviceId)
  for (const s of sessions.values()) if (s.deviceId === deviceId) forget(s)
  try { await run(ORCA_CLI, ['pair', 'revoke', deviceId, '--json'], { timeout: 15000 }) }
  catch (error) {
    if (!/device_not_found|No device or access link has that ID/.test(error.stdout + error.stderr)) {
      console.error('Device revocation pending retry')
      return false
    }
  } finally { revoking.delete(deviceId) }
  db.prepare('DELETE FROM revocations WHERE device=?').run(deviceId)
  return true
}
// A 90-day timeout exceeds Node's signed 32-bit timer limit.
function expireSessions() {
  for (const row of db.prepare('SELECT device FROM revocations').all()) void revokeDevice(row.device)
  for (const s of sessions.values()) if (s.expires <= Date.now()) void revokeDevice(s.deviceId)
}
expireSessions()
setInterval(expireSessions, 60_000).unref()

async function body(req) {
  let size = 0, chunks = []
  for await (const chunk of req) { size += chunk.length; if (size > 8192) throw Error('Body too large'); chunks.push(chunk) }
  return JSON.parse(Buffer.concat(chunks).toString())
}
// Orca rotates all unused offers of the same scope. Serialize issuance across
// web and CLI until the previous client authenticates or its reservation expires.
let issuing = false
let pending
async function issuePairing() {
  if (issuing) return null
  issuing = true
  try {
    if (pending && pending.until > Date.now()) {
      const {stdout} = await run(ORCA_CLI,['pair','devices','--json'],{timeout:5000})
      if (JSON.parse(stdout).result.devices.some(d => d.deviceId === pending.id && d.lastSeenAt == null)) return null
    }
    const {stdout} = await run(ORCA_CLI, ['pair','--rotate','--address',`wss://${machine.host}/`,'--json'],{timeout:15000})
    const result = JSON.parse(stdout).result
    if (!result?.available || !result.deviceId || !result.pairingUrl) throw Error('Invalid pairing response')
    pending = {id:result.deviceId,until:Date.now()+30000}
    return result
  } finally { issuing = false }
}
const peers = startPeers({db,run,upstream,reply,revokeDevice,issuePairing})
const server = http.createServer(async (req, res) => {
  if (req.method === 'POST' && req.url === '/peer/pair') return peers.pair(req,res)
  if (req.headers.origin === WEB_ORIGIN) {
    res.setHeader('Access-Control-Allow-Origin', WEB_ORIGIN)
    res.setHeader('Access-Control-Allow-Credentials', 'true')
    res.setHeader('Vary', 'Origin')
  }
  if (req.method === 'OPTIONS') {
    if (req.headers.origin !== WEB_ORIGIN) return reply(res, 403)
    res.writeHead(204, { 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '600' }); return res.end()
  }
  if (req.method === 'GET' && req.url === '/session') {
    if (req.headers.origin !== WEB_ORIGIN) return reply(res, 403)
    res.setHeader('X-Orca-Connect-Peers','1')
    return reply(res, session(req, res) ? 200 : 401)
  }
  if (req.method !== 'POST' || !['/pair', '/logout'].includes(req.url)) return reply(res, 404)
  if (req.headers.origin !== WEB_ORIGIN) return reply(res, 403)
  if (req.url === '/logout') {
    const s = session(req)
    res.setHeader('Set-Cookie', cookie('', 0))
    if (s && !await revokeDevice(s.deviceId)) return reply(res, 502)
    return reply(res, 200)
  }
  let data
  try { data = await body(req) } catch { return reply(res, 400) }
  if (!verify(data?.ticket)) return reply(res, 401)
  try {
    const result = await issuePairing()
    if (!result) return reply(res,409)
    const previous = session(req)
    if (previous && previous.deviceId !== result.deviceId) await revokeDevice(previous.deviceId)
    const token = randomBytes(32).toString('base64url')
    const hash = digest(token)
    const s = { hash, deviceId: result.deviceId, expires: Date.now() + sessionAge * 1000, sockets: new Set() }
    db.prepare('INSERT OR REPLACE INTO sessions (hash, deviceId, expires) VALUES (?, ?, ?)').run(hash, s.deviceId, s.expires)
    for (const old of sessions.values()) if (old.deviceId === s.deviceId) forget(old)
    sessions.set(hash, s)
    res.setHeader('Set-Cookie', cookie(token, sessionAge))
    return reply(res, 200, { pairingUrl: result.pairingUrl })
  } catch (err) { console.error('Orca pairing failed:', err.message); return reply(res, 502) }
})
server.on('upgrade', (req, socket, head) => {
  if (req.url === '/peer/socket') return peers.upgrade(req,socket,head)
  const s = session(req)
  let url
  try { url = new URL(req.url, 'http://localhost') } catch { socket.destroy(); return }
  if (!s || req.headers.origin !== WEB_ORIGIN || url.pathname !== '/' || url.searchParams.get('orca-client') !== 'web') {
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); return
  }
  const headers = { ...req.headers, host: upstream.host }
  delete headers.cookie
  const proxy = http.request({ hostname: upstream.hostname, port: upstream.port || 80, path: `${upstream.pathname === '/' ? '' : upstream.pathname}${url.pathname}${url.search}`, method: 'GET', headers })
  s.sockets.add(socket)
  socket.on('close', () => { s.sockets.delete(socket); proxy.destroy() })
  socket.on('error', () => proxy.destroy())
  proxy.on('upgrade', (response, remote, remoteHead) => {
    if (sessions.get(s.hash) !== s || s.expires <= Date.now()) { remote.destroy(); socket.destroy(); return }
    socket.write(`HTTP/1.1 ${response.statusCode} ${response.statusMessage}\r\n${response.rawHeaders.reduce((acc, h, i, a) => i % 2 ? acc : acc + `${h}: ${a[i + 1]}\r\n`, '')}\r\n`)
    if (remoteHead.length) socket.write(remoteHead)
    if (head.length) remote.write(head)
    remote.on('error', () => socket.destroy()); socket.on('error', () => remote.destroy())
    socket.on('close', () => remote.destroy()); remote.on('close', () => socket.destroy()); socket.pipe(remote).pipe(socket)
  })
  proxy.on('response', response => { response.resume(); socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n') })
  proxy.on('error', () => socket.destroy())
  proxy.end()
})
server.listen(6770, '127.0.0.1')

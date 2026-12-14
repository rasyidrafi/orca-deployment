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
const sessions = new Map()
const used = new Map()
const cookieName = '__Host-orca-connect'
const cookie = (value, age) => `${cookieName}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${age}`
const reply = (res, status, body = {}) => { res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body)) }
function session(req) {
  const match = (req.headers.cookie || '').split(';').map(x => x.trim()).find(x => x.startsWith(`${cookieName}=`))
  const token = match?.slice(cookieName.length + 1)
  const value = sessions.get(token)
  if (!value || value.expires <= Date.now()) return null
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
async function revokeDevice(deviceId) {
  for (const [token, s] of sessions) if (s.deviceId === deviceId) {
    sessions.delete(token); clearTimeout(s.timer)
    for (const socket of s.sockets) socket.destroy()
  }
  try { await run(ORCA_CLI, ['pair', 'revoke', deviceId, '--json'], { timeout: 15000 }) }
  catch { console.error('Orca device revocation failed'); return false }
  return true
}
async function body(req) {
  let size = 0, chunks = []
  for await (const chunk of req) { size += chunk.length; if (size > 8192) throw Error('Body too large'); chunks.push(chunk) }
  return JSON.parse(Buffer.concat(chunks).toString())
}
const server = http.createServer(async (req, res) => {
  if (req.headers.origin === WEB_ORIGIN) {
    res.setHeader('Access-Control-Allow-Origin', WEB_ORIGIN)
    res.setHeader('Access-Control-Allow-Credentials', 'true')
    res.setHeader('Vary', 'Origin')
  }
  if (req.method === 'OPTIONS') {
    if (req.headers.origin !== WEB_ORIGIN) return reply(res, 403)
    res.writeHead(204, { 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '600' }); return res.end()
  }
  if (req.method === 'GET' && req.url === '/session') return reply(res, session(req) ? 200 : 401)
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
    const { stdout } = await run(ORCA_CLI, ['pair', '--rotate', '--address', `wss://${machine.host}/`, '--json'], { timeout: 15000, maxBuffer: 1024 * 1024 })
    const result = JSON.parse(stdout).result
    if (!result?.available || typeof result.pairingUrl !== 'string' || typeof result.deviceId !== 'string' || !result.deviceId) throw Error('Invalid Orca pairing response')
    const previous = session(req)
    if (previous && previous.deviceId !== result.deviceId) await revokeDevice(previous.deviceId)
    else if (previous) {
      for (const [oldToken, oldSession] of sessions) if (oldSession === previous) sessions.delete(oldToken)
      clearTimeout(previous.timer)
      for (const socket of previous.sockets) socket.destroy()
    }
    const token = randomBytes(32).toString('base64url')
    const s = { deviceId: result.deviceId, expires: Date.now() + 3600000, sockets: new Set() }
    s.timer = setTimeout(() => void revokeDevice(s.deviceId), 3600000)
    s.timer.unref()
    sessions.set(token, s)
    res.setHeader('Set-Cookie', cookie(token, 3600))
    return reply(res, 200, { pairingUrl: result.pairingUrl })
  } catch (err) { console.error('Orca pairing failed:', err.message); return reply(res, 502) }
})
server.on('upgrade', (req, socket, head) => {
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
    if (![...sessions.values()].includes(s) || s.expires <= Date.now()) { remote.destroy(); socket.destroy(); return }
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

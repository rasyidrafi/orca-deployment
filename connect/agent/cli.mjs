#!/usr/bin/env node
import { registry } from './registry.mjs'
import { parseEnv } from 'node:util'
import { randomUUID } from 'node:crypto'
import { hostname, homedir } from 'node:os'
import { join, delimiter } from 'node:path'
import { access, chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'

const issuer = 'https://clerk.t3.r45.qzz.io'
const relay = 'https://orca-relay.r45.qzz.io'
const clientId = process.env.ORCA_CLIENT_ID || 'UGdAxp04ru1dMzUl'
const dir = join(homedir(), '.config', 'orca-connect')
const file = name => join(dir, name)

async function init() {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await chmod(dir, 0o700)
}
async function save(name, value) {
  const tmp = file(`.${name}.${randomUUID()}`)
  try {
    await writeFile(tmp, value, { mode: 0o600, flag: 'wx' })
    await rename(tmp, file(name))
  } finally { await rm(tmp, { force: true }) }
}
async function read(name) {
  try { return await readFile(file(name), 'utf8') } catch (err) {
    if (err.code === 'ENOENT') return null
    throw err
  }
}
async function json(url, options) {
  const response = await fetch(url, options)
  let data
  try { data = await response.json() } catch { throw Error(`Invalid response from ${new URL(url).host} (${response.status})`) }
  if (!response.ok) {
    const err = Error(data.error_description || data.error || `Request failed (${response.status})`)
    err.oauthError = data.error
    throw err
  }
  return data
}
async function discovery() {
  const data = await json(`${issuer}/.well-known/openid-configuration`)
  if (data.issuer !== issuer || !data.device_authorization_endpoint || !data.token_endpoint) throw Error('Invalid issuer discovery document')
  for (const endpoint of [data.device_authorization_endpoint, data.token_endpoint]) {
    if (new URL(endpoint).protocol !== 'https:') throw Error('Invalid issuer endpoint')
  }
  return data
}
const form = params => ({ method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params) })
async function storeTokens(tokens, previous = {}) {
  if (typeof tokens.access_token !== 'string' || !tokens.access_token) throw Error('Missing access token')
  const saved = { ...previous, ...tokens, expires_at: Date.now() + (Number(tokens.expires_in) || 0) * 1000 }
  await save('tokens.json', JSON.stringify(saved))
  return saved.access_token
}
async function login() {
  const config = await discovery()
  const device = await json(config.device_authorization_endpoint, form({ client_id: clientId, scope: 'openid profile email offline_access' }))
  if (!device.device_code || !device.user_code || !device.verification_uri || !Number.isFinite(Number(device.expires_in))) throw Error('Invalid device authorization response')
  console.log(`Open ${device.verification_uri_complete || device.verification_uri} and enter code ${device.user_code}`)
  const deadline = Date.now() + Number(device.expires_in) * 1000
  let interval = Math.max(1, Number(device.interval) || 5) * 1000
  while (Date.now() + interval < deadline) {
    await delay(interval)
    try {
      const tokens = await json(config.token_endpoint, form({ grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: device.device_code, client_id: clientId }))
      await storeTokens(tokens)
      console.log('Logged in.')
      return
    } catch (err) {
      if (err.oauthError === 'slow_down') interval += 5000
      else if (err.oauthError !== 'authorization_pending') throw err
    }
  }
  throw Error('Device authorization expired; try login again')
}
async function accessToken() {
  if (process.env.ORCA_ACCESS_TOKEN) return process.env.ORCA_ACCESS_TOKEN
  const raw = await read('tokens.json')
  if (!raw) throw Error('Run login first or set ORCA_ACCESS_TOKEN')
  const tokens = JSON.parse(raw)
  if (tokens.access_token && tokens.expires_at > Date.now() + 30000) return tokens.access_token
  if (!tokens.refresh_token) throw Error('Login expired; run login again')
  const config = await discovery()
  const refreshed = await json(config.token_endpoint, form({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId }))
  return storeTokens(refreshed, tokens)
}
async function machineId() {
  let id = await read('id')
  if (!id) {
    id = randomUUID()
    try { await writeFile(file('id'), id, { mode: 0o600, flag: 'wx' }) }
    catch (err) { if (err.code !== 'EEXIST') throw err; id = await read('id') }
  }
  id = id.trim()
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) throw Error('Invalid local machine ID')
  return id
}
async function orcaCli() {
  if (process.env.ORCA_CLI) return process.env.ORCA_CLI
  for (const path of (process.env.PATH || '').split(delimiter)) {
    const candidate = join(path || '.', 'orca-ide')
    try { await access(candidate, constants.X_OK); return candidate } catch {}
  }
  throw Error('Cannot find orca-ide; set ORCA_CLI')
}
async function request(action, id) {
  const token = await accessToken()
  return json(`${relay}/${action}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ id, name: hostname() }) })
}
async function link() {
  const id = await machineId()
  const cli = await orcaCli()
  const result = await request('link', id)
  if (result.id !== id || typeof result.secret !== 'string' || !result.secret || typeof result.tunnelToken !== 'string' || !result.tunnelToken || typeof result.origin !== 'string' || new URL(result.origin).origin !== result.origin || new URL(result.origin).protocol !== 'https:') throw Error('Invalid link response')
  const env = { MACHINE_ID: id, MACHINE_SECRET: result.secret, MACHINE_ORIGIN: result.origin, WEB_ORIGIN: 'https://orca.r45.qzz.io', ORCA_CLI: cli, ORCA_ENDPOINT: process.env.ORCA_ENDPOINT || 'ws://127.0.0.1:6768' }
  await save('tunnel', result.tunnelToken)
  await save('agent.env', Object.entries(env).map(([key, value]) => `${key}=${JSON.stringify(value)}`).join('\n') + '\n')
  console.log(`Linked ${hostname()} at ${result.origin}`)
}
async function connect() {
  if (!process.env.ORCA_ACCESS_TOKEN && !await read('tokens.json')) await login()
  try { await link() } catch (err) {
    if (process.env.ORCA_ACCESS_TOKEN || !['invalid_grant', 'invalid_token'].includes(err.oauthError) &&
        !['Login expired; run login again', 'Request failed (401)'].includes(err.message)) throw err
    await login()
    await link()
  }
}
async function ready() {
  const env = await read('agent.env')
  const origin = JSON.parse(env.match(/^MACHINE_ORIGIN=(.+)$/m)[1])
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      const response = await fetch(origin + '/session', {
        headers: { Origin: 'https://orca.r45.qzz.io' }, signal: AbortSignal.timeout(3000)
      })
      if (response.status === 401 && response.headers.get('x-orca-connect-peers') === '1' && response.headers.get('access-control-allow-origin') === 'https://orca.r45.qzz.io') {
        const { createConnection } = await import('node:net')
        await new Promise((resolve, reject) => {
          const socket = createConnection(6768, '127.0.0.1', () => { socket.destroy(); resolve() })
          socket.once('error', reject)
        })
        console.log('Online. Open https://orca.r45.qzz.io/ to access this machine.')
        return
      }
    } catch { /* DNS and the tunnel can take a few seconds to become available. */ }
    await delay(2000)
  }
  throw Error('Machine registered but not reachable yet. Check orca-connect status and orca-connect logs.')
}
// The relay unlink is idempotent. On failure keep the local configuration
// and ledger so the operator can retry even after DNS has been removed.
async function cleanupLocal() {
  const { execFileSync } = await import('node:child_process')
  const { DatabaseSync } = await import('node:sqlite')
  const env = parseEnv(await read('agent.env'))
  execFileSync('systemctl',['--user','stop','orca-connect.service'],{stdio:'inherit'})
  const db = new DatabaseSync(file('sessions.sqlite'))
  const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r=>r.name))
  const call = args => JSON.parse(execFileSync(env.ORCA_CLI,[...args,'--json'],{timeout:20000})).result
  try {
    if (tables.has('remote_hosts')) {
      const environments = call(['environment','list']).environments
      for (const {env:id} of db.prepare('SELECT env FROM remote_hosts').all()) {
        if (environments.some(e => e.id === id)) call(['environment','rm','--environment',id])
        db.prepare('DELETE FROM remote_hosts WHERE env=?').run(id)
      }
    }
    const devices = call(['pair','devices']).devices
    for (const [table,column] of [['incoming_hosts','device'],['sessions','deviceId'],['revocations','device']]) {
      if (!tables.has(table)) continue
      for (const {id} of db.prepare(`SELECT ${column} AS id FROM ${table}`).all()) {
        if (devices.some(d => d.deviceId === id)) {
          call(['pair','revoke',id])
          devices.splice(devices.findIndex(d => d.deviceId === id),1)
        }
        db.prepare(`DELETE FROM ${table} WHERE ${column}=?`).run(id)
      }
    }
  } finally { db.close() }
}
async function unlink() {
  const id = await read('id')
  if (!id) throw Error('This machine has no local ID')
  await request('unlink', id.trim())
  await cleanupLocal()
  await rm(file('agent.env'), { force: true })
  await rm(file('tunnel'), { force: true })
  console.log('Unlinked this machine.')
}
try {
  if (process.argv[2] === '--auto-approve' && process.argv.length === 3) process.argv.splice(2,1,'auto-approve','on')
  const command = process.argv[2]
  await init()
  if (['list','allow','revoke','rename','sync','auto-approve'].includes(command)) {
    const value = process.argv[3]
    if (process.argv.length !== (['list','sync'].includes(command) ? 3 : 4)) throw Error('Expected list, sync, allow <ID>, revoke <ID> or rename <name>')
    if (command === 'auto-approve' && !['on','off'].includes(value)) throw Error('Usage: orca-connect auto-approve on|off')
    const raw = await read('agent.env')
    if (!raw) throw Error('Link this machine first')
    const env = parseEnv(raw)
    const rows = await registry(env,command === 'sync' ? 'list' : command,value)
    const self = rows.find(row => row.id === env.MACHINE_ID)
    if (self?.auto_approve !== undefined) console.log('Auto-approve:', self.auto_approve ? 'on (same-account machines)' : 'off')
    for (const row of rows) {
      const state = row.id === env.MACHINE_ID ? 'local' : row.blocked ? 'blocked' : row.allowed ? row.incoming ? 'approved' : 'waiting' : row.incoming ? 'requested' : 'pending'
      console.log(row.id, row.online ? 'online ' : 'offline', state.padEnd(10), row.name.replace(/[^a-zA-Z0-9_.-]/g,'-'))
    }
    if (command !== 'list') {
      const { execFileSync } = await import('node:child_process')
      try { execFileSync('systemctl',['--user','kill','--kill-whom=main','--signal=SIGUSR2','orca-connect.service'],{stdio:'ignore'}) }
      catch { console.warn('Run the updated gateway for automatic synchronization.') }
    }
  } else {
    if (process.argv.length !== 3 || !['login','link','unlink','connect','ready'].includes(command)) throw Error('Invalid command')
    await ({ login, link, unlink, connect, ready })[command]()
  }
} catch (err) {
  console.error(`orca-connect: ${err.message}`)
  process.exitCode = 1
}

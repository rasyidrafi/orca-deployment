import { initPeers, peerRequest } from "./peers.mjs"
import { createClerkClient } from '@clerk/backend'
import { provision, unlink } from './provision.mjs'
import http from 'node:http'
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { createRemoteJWKSet, jwtVerify } from 'jose'
import pg from 'pg'

const issuer = 'https://clerk.t3.r45.qzz.io'
const { DATABASE_URL, CLIENT_ID, CLIENT_SECRET, OWNER_ID, WEB_ORIGIN, CONNECT_ORIGIN } = process.env
for (const [key, value] of Object.entries({ DATABASE_URL, CLIENT_ID, CLIENT_SECRET, OWNER_ID, WEB_ORIGIN, CONNECT_ORIGIN })) {
  if (!value) throw new Error(`${key} is required`)
}
for (const value of [WEB_ORIGIN, CONNECT_ORIGIN]) {
  if (new URL(value).origin !== value || !value.startsWith('https://')) throw new Error('Origins must be HTTPS origins without a trailing slash')
}
const pool = new pg.Pool({ connectionString: DATABASE_URL })
await initPeers(pool)
const clerk = createClerkClient({secretKey: process.env.CLERK_SECRET_KEY, publishableKey: process.env.CLERK_PUBLISHABLE_KEY})
const logins = new Map()
const sessionAge = 90 * 24 * 60 * 60
const digest = token => createHash('sha256').update(token).digest()
await pool.query(`CREATE TABLE IF NOT EXISTS browser_sessions (
  token_hash bytea PRIMARY KEY, owner_id text NOT NULL, expires_at timestamptz NOT NULL
)`)
const random = () => randomBytes(32).toString('base64url')
const cookie = (name, value, age) => `${name}=${value}; Path=/; Max-Age=${age}; Secure; HttpOnly; SameSite=Lax`
const getCookie = (req, name) => (req.headers.cookie ?? '').split(';').map(s => s.trim()).find(s => s.startsWith(`${name}=`))?.slice(name.length + 1)
const clearExpired = (map) => { for (const [key, value] of map) if (value.expires <= Date.now()) map.delete(key) }
const reply = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(body))
}
let discovery
async function oidc() {
  if (!discovery) {
    discovery = (async () => {
      const response = await fetch(`${issuer}/.well-known/openid-configuration`)
      if (!response.ok) throw new Error('OIDC discovery failed')
      const config = await response.json()
      if (config.issuer !== issuer) throw new Error('Unexpected OIDC issuer')
      for (const key of ['authorization_endpoint', 'token_endpoint', 'jwks_uri']) {
        if (new URL(config[key]).protocol !== 'https:') throw new Error('OIDC endpoint must use HTTPS')
      }
      return { config, jwks: createRemoteJWKSet(new URL(config.jwks_uri)) }
    })().catch(error => { discovery = undefined; throw error })
  }
  return discovery
}
async function bodyJson(req) {
  let data = ''
  for await (const chunk of req) {
    data += chunk
    if (Buffer.byteLength(data) > 8192) throw new Error('Body too large')
  }
  return JSON.parse(data)
}
const server = http.createServer(async (req, res) => {
  try {
    clearExpired(logins)
    const url = new URL(req.url, CONNECT_ORIGIN)
    const origin = req.headers.origin
    if (origin === WEB_ORIGIN) {
      res.setHeader('Access-Control-Allow-Origin', WEB_ORIGIN)
      res.setHeader('Access-Control-Allow-Credentials', 'true')
      res.setHeader('Vary', 'Origin')
    }
    if (req.method === 'OPTIONS') {
      if (origin !== WEB_ORIGIN) return reply(res, 403, { error: 'Forbidden' })
      res.writeHead(204, { 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' })
      return res.end()
    }
    if (req.method === 'POST' && url.pathname === '/peers') {
      if (origin || !req.headers.authorization?.startsWith('Bearer ')) return reply(res, 403, {})
      return await peerRequest(pool, OWNER_ID, req.headers.authorization.slice(7), await bodyJson(req),
        (status, data) => reply(res, status, data))
    }
    if (req.method === 'POST' && ['/link', '/unlink'].includes(url.pathname)) {
      if (origin || !req.headers.authorization?.startsWith('Bearer ')) return reply(res, 401, {})
      const state = await clerk.authenticateRequest(new Request(CONNECT_ORIGIN, {
        headers: { Authorization: req.headers.authorization }
      }), { acceptsToken: 'oauth_token' })
      const auth = state.toAuth()
      if (!state.isAuthenticated || auth?.userId !== OWNER_ID || auth.clientId !== process.env.CLI_CLIENT_ID) return reply(res, 403, {})
      const { id, name } = await bodyJson(req)
      if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/.test(id)) return reply(res, 400, {})
      if (url.pathname === '/unlink') {
        await unlink(pool, OWNER_ID, id)
        return reply(res, 200, { ok: true })
      }
      return reply(res, 200, await provision(pool, OWNER_ID, id, name))
    }
    if (req.method === 'POST' && origin !== WEB_ORIGIN) return reply(res, 403, { error: 'Forbidden' })
    if (req.method === 'GET' && url.pathname === '/login') {
      const { config } = await oidc()
      const state = random(), verifier = random(), nonce = random()
      logins.set(state, { verifier, nonce, expires: Date.now() + 10 * 60_000 })
      const authorize = new URL(config.authorization_endpoint)
      authorize.search = new URLSearchParams({ client_id: CLIENT_ID, redirect_uri: `${CONNECT_ORIGIN}/callback`, response_type: 'code', scope: 'openid', state, nonce, code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' })
      res.setHeader('Set-Cookie', cookie('orca_login', state, 600))
      res.writeHead(302, { Location: authorize.toString(), 'Cache-Control': 'no-store' })
      return res.end()
    }
    if (req.method === 'GET' && url.pathname === '/callback') {
      const state = url.searchParams.get('state')
      const login = logins.get(state)
      if (state) logins.delete(state)
      res.setHeader('Set-Cookie', cookie('orca_login', '', 0))
      if (!state || state !== getCookie(req, 'orca_login') || !login || !url.searchParams.get('code')) return reply(res, 400, { error: 'Invalid login' })
      const { config, jwks } = await oidc()
      const tokenResponse = await fetch(config.token_endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: `Basic ${Buffer.from(`${encodeURIComponent(CLIENT_ID)}:${encodeURIComponent(CLIENT_SECRET)}`).toString('base64')}` },
        body: new URLSearchParams({ grant_type: 'authorization_code', code: url.searchParams.get('code'), redirect_uri: `${CONNECT_ORIGIN}/callback`, code_verifier: login.verifier })
      })
      if (!tokenResponse.ok) return reply(res, 401, { error: 'Authentication failed' })
      const token = await tokenResponse.json()
      const { payload } = await jwtVerify(token.id_token, jwks, { issuer, audience: CLIENT_ID, requiredClaims: ['exp', 'iat', 'sub', 'nonce'] })
      if (payload.nonce !== login.nonce || payload.sub !== OWNER_ID) return reply(res, 403, { error: 'Forbidden' })
      const session = random()
      await pool.query('DELETE FROM browser_sessions WHERE expires_at <= now()')
      await pool.query(
        'INSERT INTO browser_sessions (token_hash, owner_id, expires_at) VALUES ($1, $2, now() + make_interval(secs => $3))',
        [digest(session), OWNER_ID, sessionAge]
      )
      res.setHeader('Set-Cookie', [cookie('orca_login', '', 0), cookie('orca_session', session, sessionAge)])
      res.writeHead(302, { Location: `${WEB_ORIGIN}/`, 'Cache-Control': 'no-store' })
      return res.end()
    }
    const sessionId = getCookie(req, 'orca_session')
    if (req.method === 'POST' && url.pathname === '/logout') {
      if (sessionId) await pool.query('DELETE FROM browser_sessions WHERE token_hash = $1', [digest(sessionId)])
      res.setHeader('Set-Cookie', cookie('orca_session', '', 0))
      return reply(res, 200, { ok: true })
    }
    if (req.method === 'GET' && ['/account','/catalog'].includes(url.pathname)) {
      if (origin !== WEB_ORIGIN || !sessionId) return reply(res,401,{})
      const session = await pool.query('SELECT 1 FROM browser_sessions WHERE token_hash=$1 AND owner_id=$2 AND expires_at>now()', [digest(sessionId),OWNER_ID])
      if (!session.rowCount) return reply(res,401,{})
      if (url.pathname === '/catalog') {
        const result = await pool.query('SELECT id,name,origin FROM machines WHERE owner_id=$1 AND dns_record_id IS NOT NULL ORDER BY id',[OWNER_ID])
        return reply(res,200,result.rows)
      }
      const user = await clerk.users.getUser(OWNER_ID)
      return reply(res,200,{
        name: [user.firstName,user.lastName].filter(Boolean).join(' ') || user.username || 'T3 Connect',
        email: user.primaryEmailAddress?.emailAddress || '',
        image: user.imageUrl
      })
    }
    if ((req.method === 'GET' && url.pathname === '/machines') || (req.method === 'POST' && url.pathname === '/ticket')) {
      if (origin !== WEB_ORIGIN) return reply(res, 403, { error: 'Forbidden' })
      if (!sessionId) return reply(res, 401, { error: 'Unauthorized' })
      const renewed = await pool.query(
        `UPDATE browser_sessions SET expires_at = now() + make_interval(secs => $3)
         WHERE token_hash = $1 AND owner_id = $2 AND expires_at > now()`,
        [digest(sessionId), OWNER_ID, sessionAge]
      )
      if (!renewed.rowCount) return reply(res, 401, { error: 'Unauthorized' })
      res.setHeader('Set-Cookie', cookie('orca_session', sessionId, sessionAge))
      if (url.pathname === '/machines') {
        const result = await pool.query('SELECT id, name, origin FROM machines WHERE owner_id = $1 AND dns_record_id IS NOT NULL ORDER BY id', [OWNER_ID])
        return reply(res, 200, result.rows)
      }
      let body
      try { body = await bodyJson(req) } catch { return reply(res, 400, { error: 'Invalid JSON' }) }
      if (!body || typeof body.id !== 'string') return reply(res, 400, { error: 'Invalid id' })
      const result = await pool.query('SELECT id, secret FROM machines WHERE id = $1 AND owner_id = $2 AND dns_record_id IS NOT NULL', [body.id, OWNER_ID])
      if (!result.rows.length) return reply(res, 404, { error: 'Machine not found' })
      const machine = result.rows[0]
      const payload = Buffer.from(JSON.stringify({ id: machine.id, exp: Math.floor(Date.now() / 1000) + 60, nonce: random() })).toString('base64url')
      const signature = createHmac('sha256', machine.secret).update(payload).digest('base64url')
      return reply(res, 200, { ticket: `${payload}.${signature}` })
    }
    return reply(res, 404, { error: 'Not found' })
  } catch (error) {
    console.error('Connect request failed:', error.message)
    if (!res.headersSent) reply(res, 500, { error: 'Internal server error' })
    else res.destroy()
  }
})
server.listen(8080, '0.0.0.0', () => console.log('Connect server listening on port 8080'))

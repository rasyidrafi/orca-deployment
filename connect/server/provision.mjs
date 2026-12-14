import { createHash, randomBytes } from 'node:crypto'

const api = 'https://api.cloudflare.com/client/v4'

function settings() {
  const { CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_ZONE_ID: zone, BASE_DOMAIN: domain } = process.env
  if (!token || !account || !zone || !domain) throw new Error('Cloudflare provisioning environment is incomplete')
  if (!/^(?=.{1,253}$)[a-z0-9]+(?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9]+(?:[a-z0-9-]*[a-z0-9])?)+$/.test(domain)) throw new Error('Invalid BASE_DOMAIN')
  return { token, account: encodeURIComponent(account), zone: encodeURIComponent(zone), domain }
}

async function request(cfg, path, method = 'GET', body, missingOK = false) {
  const response = await fetch(`${api}${path}`, {
    method,
    headers: { Authorization: `Bearer ${cfg.token}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  })
  if (missingOK && response.status === 404) return null
  const data = await response.json()
  if (!response.ok || !data.success) throw new Error(`Cloudflare ${method} ${path} failed (${response.status}): ${JSON.stringify(data.errors ?? [])}`)
  return data.result
}

function checkIdentity(ownerId, environmentId) {
  if (typeof ownerId !== 'string' || !ownerId || typeof environmentId !== 'string' || !environmentId) throw new Error('Invalid machine identity')
}

// A session lock serializes retries while each completed step is persisted immediately.
async function locked(pool, ownerId, environmentId, fn) {
  checkIdentity(ownerId, environmentId)
  const client = await pool.connect()
  const key = JSON.stringify([ownerId, environmentId])
  let acquired = false
  try {
    await client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [key])
    acquired = true
    return await fn(client)
  } finally {
    try { if (acquired) await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [key]) } finally { client.release() }
  }
}

export async function provision(pool, ownerId, environmentId, name) {
  if (typeof name !== 'string' || !name.trim()) throw new Error('Invalid machine name')
  const cfg = settings()
  const digest = createHash('sha256').update(`prod:${ownerId}:${environmentId}`).digest('hex').slice(0, 16)
  const hostname = `prod-${digest}.${cfg.domain}`
  const origin = `https://${hostname}`
  const tunnelName = `orcarelay-managedendpoint-prod-${digest}`
  const tunnels = `/accounts/${cfg.account}/cfd_tunnel`
  const dns = `/zones/${cfg.zone}/dns_records`
  return locked(pool, ownerId, environmentId, async client => {
    let { rows } = await client.query('SELECT * FROM machines WHERE owner_id = $1 AND environment_id = $2', [ownerId, environmentId])
    let machine = rows[0]
    if (!machine) {
      ;({ rows } = await client.query('INSERT INTO machines (id, name, origin, secret, owner_id, environment_id) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *', [environmentId, name, origin, randomBytes(32).toString('base64url'), ownerId, environmentId]))
      machine = rows[0]
    }
    if (machine.origin !== origin) throw new Error('Machine origin does not match configured domain')
    if (!machine.tunnel_id) {
      const tunnel = await request(cfg, tunnels, 'POST', { name: tunnelName, config_src: 'cloudflare' })
      if (!tunnel?.id) throw new Error('Cloudflare did not return a tunnel ID')
      machine.tunnel_id = tunnel.id
      await client.query('UPDATE machines SET tunnel_id = $1 WHERE id = $2', [machine.tunnel_id, machine.id])
    }
    const tunnelPath = `${tunnels}/${encodeURIComponent(machine.tunnel_id)}`
    await request(cfg, `${tunnelPath}/configurations`, 'PUT', { config: { ingress: [{ hostname, service: 'http://127.0.0.1:6770' }, { service: 'http_status:404' }] } })
    const target = `${machine.tunnel_id}.cfargotunnel.com`
    if (!machine.dns_record_id) {
      // Recover only the CNAME targeting this machine's previously recorded tunnel.
      const existing = await request(cfg, `${dns}?name=${encodeURIComponent(hostname)}`)
      if (existing.length && (existing.length !== 1 || existing[0].type !== 'CNAME' || existing[0].content !== target || !existing[0].proxied)) throw new Error('DNS hostname is already in use')
      const record = existing[0] ?? await request(cfg, dns, 'POST', { type: 'CNAME', name: hostname, content: target, proxied: true })
      if (!record?.id) throw new Error('Cloudflare did not return a DNS record ID')
      machine.dns_record_id = record.id
      await client.query('UPDATE machines SET dns_record_id = $1 WHERE id = $2', [machine.dns_record_id, machine.id])
    } else {
      const record = await request(cfg, `${dns}/${encodeURIComponent(machine.dns_record_id)}`)
      if (record.name !== hostname || record.type !== 'CNAME' || record.content !== target) throw new Error('Managed DNS record has changed')
      if (!record.proxied) await request(cfg, `${dns}/${encodeURIComponent(machine.dns_record_id)}`, 'PATCH', { proxied: true })
    }
    const tunnelToken = await request(cfg, `${tunnelPath}/token`)
    if (typeof tunnelToken !== 'string' || !tunnelToken) throw new Error('Cloudflare did not return a tunnel token')
    if (machine.name !== name) await client.query('UPDATE machines SET name = $1 WHERE id = $2', [name, machine.id])
    return { id: machine.id, origin, secret: machine.secret, tunnelToken }
  })
}

export async function unlink(pool, ownerId, environmentId) {
  const cfg = settings()
  return locked(pool, ownerId, environmentId, async client => {
    const { rows } = await client.query('SELECT * FROM machines WHERE owner_id = $1 AND environment_id = $2', [ownerId, environmentId])
    const machine = rows[0]
    if (!machine) return
    const dns = `/zones/${cfg.zone}/dns_records`
    if (!machine.dns_record_id && machine.tunnel_id) {
      const hostname = new URL(machine.origin).hostname
      const records = await request(cfg, `${dns}?name=${encodeURIComponent(hostname)}`)
      machine.dns_record_id = records.find(r => r.type === 'CNAME' && r.content === `${machine.tunnel_id}.cfargotunnel.com`)?.id
    }
    if (machine.dns_record_id) {
      const path = `${dns}/${encodeURIComponent(machine.dns_record_id)}`
      const record = await request(cfg, path, 'GET', undefined, true)
      if (record && (record.name !== new URL(machine.origin).hostname || record.type !== 'CNAME' || record.content !== `${machine.tunnel_id}.cfargotunnel.com`)) throw new Error('Managed DNS record has changed')
      if (record) await request(cfg, path, 'DELETE', undefined, true)
      await client.query('UPDATE machines SET dns_record_id = NULL WHERE id = $1', [machine.id])
    }
    if (machine.tunnel_id) {
      const path = `/accounts/${cfg.account}/cfd_tunnel/${encodeURIComponent(machine.tunnel_id)}`
      await request(cfg, `${path}/connections`, 'DELETE', undefined, true)
      await request(cfg, path, 'DELETE', undefined, true)
      await client.query('UPDATE machines SET tunnel_id = NULL WHERE id = $1', [machine.id])
    }
    await client.query('DELETE FROM machines WHERE id = $1', [machine.id])
  })
}

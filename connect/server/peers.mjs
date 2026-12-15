import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

export async function initPeers(pool) {
  await pool.query(`
    ALTER TABLE machines ADD COLUMN IF NOT EXISTS last_seen timestamptz;
    ALTER TABLE machines ADD COLUMN IF NOT EXISTS auto_approve_key text;
    CREATE TABLE IF NOT EXISTS peer_permissions (
      source text REFERENCES machines(id) ON DELETE CASCADE,
      target text REFERENCES machines(id) ON DELETE CASCADE,
      grant_key text NOT NULL,
      PRIMARY KEY (source, target), CHECK (source <> target)
    )`)
}

// Authenticate with this machine's credential, never with a user's OAuth refresh token.
export async function peerRequest(pool, owner, token, body, send) {
  const { id, action, target, name } = body ?? {}
  const { rows: [self] } = await pool.query(
    'SELECT secret FROM machines WHERE owner_id=$1 AND id=$2 AND dns_record_id IS NOT NULL', [owner, id])
  if (!self || !token) return send(401, {})
  const expected = createHmac('sha256', self.secret).update('connect-registry-v1').digest()
  const given = Buffer.from(token, 'base64url')
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return send(401, {})

  if (action === 'allow' || action === 'revoke') {
    if (typeof target !== 'string' || target === id) return send(400, {})
    // An empty grant is an explicit deny. Only the revoking machine can lift it.
    const result = await pool.query(`INSERT INTO peer_permissions (source,target,grant_key)
      SELECT $1,id,$4 FROM machines WHERE id=$2 AND owner_id=$3 AND dns_record_id IS NOT NULL
      ON CONFLICT (source,target) DO UPDATE SET grant_key=CASE
        WHEN excluded.grant_key='' OR peer_permissions.grant_key='' THEN excluded.grant_key
        ELSE peer_permissions.grant_key END`,
    [id, target, owner, action === 'allow' ? randomBytes(32).toString('base64url') : ''])
    if (!result.rowCount) return send(404, { error: 'Unknown machine ID' })
  } else if (action === 'auto-approve') {
    if (!['on','off'].includes(target)) return send(400, {})
    await pool.query(`UPDATE machines SET auto_approve_key=CASE WHEN $2 THEN
      coalesce(auto_approve_key,$3) ELSE NULL END WHERE id=$1 AND owner_id=$4`,
    [id,target === 'on',randomBytes(32).toString('base64url'),owner])
  } else if (action === 'rename') {
    if (typeof name !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/.test(name)) return send(400, {error:'Invalid machine name'})
    await pool.query('UPDATE machines SET name=$2 WHERE id=$1', [id,name])
  } else if (action === 'heartbeat') {
    await pool.query('UPDATE machines SET last_seen=now() WHERE id=$1', [id])
  } else if (action !== 'list') return send(400, {})

  const { rows } = await pool.query(`
    WITH grants AS (
      SELECT m.id,m.name,m.origin,coalesce(m.last_seen>now()-interval '45 seconds',false) AS online,
        m.auto_approve_key IS NOT NULL AS auto_approve,
        coalesce(a.grant_key='',false) AS blocked,
        nullif(coalesce(a.grant_key,encode(sha256(convert_to(me.auto_approve_key||m.id,'UTF8')),'hex')),'') AS outbound,
        nullif(coalesce(b.grant_key,encode(sha256(convert_to(m.auto_approve_key||me.id,'UTF8')),'hex')),'') AS inbound
      FROM machines me JOIN machines m ON m.owner_id=me.owner_id
      LEFT JOIN peer_permissions a ON a.source=me.id AND a.target=m.id
      LEFT JOIN peer_permissions b ON b.source=m.id AND b.target=me.id
      WHERE me.id=$1 AND me.owner_id=$2 AND me.dns_record_id IS NOT NULL AND m.dns_record_id IS NOT NULL
    )
    SELECT id,name,origin,online,auto_approve,blocked,
      outbound IS NOT NULL AND id<>$1 AS allowed, inbound IS NOT NULL AND id<>$1 AS incoming,
      CASE WHEN id<>$1 AND $3 THEN
        CASE WHEN id<$1 THEN inbound||outbound ELSE outbound||inbound END
      END AS credential
    FROM grants ORDER BY id`, [id,owner,action==='heartbeat'])
  return send(200, rows)
}

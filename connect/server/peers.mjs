import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

export async function initPeers(pool) {
  await pool.query(`
    ALTER TABLE machines ADD COLUMN IF NOT EXISTS last_seen timestamptz;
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
    if (action === 'allow') {
      const result = await pool.query(`INSERT INTO peer_permissions (source,target,grant_key)
        SELECT $1,id,$4 FROM machines WHERE id=$2 AND owner_id=$3 AND dns_record_id IS NOT NULL
        ON CONFLICT (source,target) DO UPDATE SET grant_key=peer_permissions.grant_key`,
      [id, target, owner, randomBytes(32).toString('base64url')])
      if (!result.rowCount) return send(404, { error: 'Unknown machine ID' })
    } else {
      await pool.query('DELETE FROM peer_permissions WHERE (source=$1 AND target=$2) OR (source=$2 AND target=$1)', [id,target])
    }
  } else if (action === 'rename') {
    if (typeof name !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/.test(name)) return send(400, {error:'Invalid machine name'})
    await pool.query('UPDATE machines SET name=$2 WHERE id=$1', [id,name])
  } else if (action === 'heartbeat') {
    await pool.query('UPDATE machines SET last_seen=now() WHERE id=$1', [id])
  } else if (action !== 'list') return send(400, {})

  const { rows } = await pool.query(`
    SELECT m.id,m.name,m.origin,coalesce(m.last_seen>now()-interval '45 seconds',false) AS online,
      a.source IS NOT NULL AS allowed,b.source IS NOT NULL AS incoming,
      CASE WHEN a.source IS NOT NULL AND b.source IS NOT NULL AND $3 THEN
        CASE WHEN m.id<$1 THEN b.grant_key||a.grant_key ELSE a.grant_key||b.grant_key END
      END AS credential
    FROM machines m
    LEFT JOIN peer_permissions a ON a.source=$1 AND a.target=m.id
    LEFT JOIN peer_permissions b ON b.source=m.id AND b.target=$1
    WHERE m.owner_id=$2 AND m.dns_record_id IS NOT NULL ORDER BY m.id`, [id,owner,action==='heartbeat'])
  return send(200, rows)
}

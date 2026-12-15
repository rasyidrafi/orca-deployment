import { createHmac } from 'node:crypto'
export async function registry({ MACHINE_ID: id, MACHINE_SECRET: secret }, action, value) {
  const token = createHmac('sha256', secret).update('connect-registry-v1').digest('base64url')
  const response = await fetch('https://orca-relay.r45.qzz.io/peers', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id, action, ...(action === 'rename' ? { name: value } : { target: value }) })
  })
  if (!response.ok) {
    const error = Error('Connect registry returned ' + response.status)
    error.status = response.status
    throw error
  }
  return response.json()
}

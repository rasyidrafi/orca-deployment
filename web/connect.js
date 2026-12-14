const CONNECT_ORIGIN = 'https://orca-connect.r45.qzz.io'
const MANAGED_KEY = 'orca.connect.machine.v1'
const ENVIRONMENT_KEY = 'orca.web.runtimeEnvironment.v1'
const boot = document.currentScript.dataset.boot
const root = document.getElementById('root')
const params = new URLSearchParams(location.search)
const manage = params.has('connect')
let machine
try { machine = JSON.parse(localStorage.getItem(MANAGED_KEY) || 'null') } catch { machine = null }

function validOrigin(value) {
  try { const url = new URL(value); return url.protocol === 'https:' && url.origin === value } catch { return false }
}
if (!machine || !validOrigin(machine.origin)) machine = null

async function request(url, options = {}) {
  return fetch(url, { credentials: 'include', ...options })
}
async function post(url, data) {
  return request(url, { method: 'POST', ...(data === undefined ? {} : {
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data)
  }) })
}
function startOrca() {
  const script = document.createElement('script')
  script.type = 'module'
  script.src = boot
  document.head.append(script)
  if (!machine) return
  const link = document.createElement('a')
  link.href = '?connect'
  link.textContent = 'Connect / sign out'
  link.className = 'orca-connect-link'
  document.body.append(link)
}
function button(label, action) {
  const el = document.createElement('button')
  el.textContent = label
  el.onclick = action
  return el
}
function screen() {
  root.replaceChildren()
  const panel = document.createElement('main')
  panel.className = 'orca-connect'
  const title = document.createElement('h1')
  title.textContent = 'Connect to Orca'
  const status = document.createElement('p')
  status.setAttribute('role', 'status')
  panel.append(title, status)
  root.append(panel)
  return { panel, status }
}
async function showConnect(message = '') {
  const { panel, status } = screen()
  status.textContent = message || 'Loading machines…'
  async function disconnect() {
    if (!machine) return true
    const previous = machine
    machine = null
    localStorage.removeItem(MANAGED_KEY)
    localStorage.removeItem(ENVIRONMENT_KEY)
    try {
      const response = await request(previous.origin + '/logout', { method: 'POST', signal: AbortSignal.timeout(4000) })
      return response.ok || response.status === 401
    } catch { return false }
  }
  const manual = button('Use manual pairing', async () => {
    await disconnect()
    params.delete('connect')
    history.replaceState(null, '', location.pathname + (params.size ? '?' + params : '') + location.hash)
    startOrca()
  })
  panel.append(manual)
  const signout = button('Sign out', async () => {
    status.textContent = 'Signing out…'
    const revoked = await disconnect()
    try {
      const logout = await post(CONNECT_ORIGIN + '/logout')
      if (!logout.ok && logout.status !== 401) throw new Error('Could not sign out from Connect.')
      await showConnect(revoked ? 'Signed out.' : 'Signed out. Could not confirm machine revocation.')
    } catch (error) { status.textContent = error.message }
  })
  panel.append(signout)
  try {
    const response = await request(CONNECT_ORIGIN + '/machines')
    if (response.status === 401) {
      status.textContent = message || 'Sign in to choose a machine.'
      const link = document.createElement('a')
      link.href = CONNECT_ORIGIN + '/login'
      link.textContent = 'Sign in with Google'
      if (!machine) signout.remove()
      status.after(link)
      return
    }
    if (!response.ok) throw new Error('Could not load machines.')
    const machines = await response.json()
    if (!Array.isArray(machines)) throw new Error('Invalid machine list.')
    status.textContent = message || (machines.length ? 'Choose a machine.' : 'No machines available.')
    for (const entry of machines) {
      if (typeof entry.id !== 'string' || typeof entry.name !== 'string' || !validOrigin(entry.origin)) continue
      status.after(button(entry.name, async () => {
        status.textContent = 'Connecting…'
        for (const el of panel.querySelectorAll("button")) el.disabled = true
        try {
          const ticketResponse = await post(CONNECT_ORIGIN + '/ticket', { id: entry.id })
          if (!ticketResponse.ok) throw new Error('Could not get a connection ticket.')
          const { ticket } = await ticketResponse.json()
          if (typeof ticket !== 'string') throw new Error('Invalid connection ticket.')
          const pairResponse = await post(entry.origin + '/pair', { ticket })
          if (!pairResponse.ok) throw new Error('Could not pair with machine.')
          const { pairingUrl } = await pairResponse.json()
          if (typeof pairingUrl !== 'string' || !pairingUrl.startsWith('orca://pair')) throw new Error('Invalid pairing link.')
          if (machine && machine.origin !== entry.origin) await disconnect()
          localStorage.removeItem(ENVIRONMENT_KEY)
          localStorage.setItem(MANAGED_KEY, JSON.stringify({ id: entry.id, origin: entry.origin }))
          history.replaceState(null, '', location.pathname + '#pairing=' + encodeURIComponent(pairingUrl))
          startOrca()
        } catch (error) {
          status.textContent = error.message || 'Connection failed.'
          for (const el of panel.querySelectorAll('button')) el.disabled = false
        }
      }))
    }
  } catch (error) { status.textContent = error.message || 'Could not reach Connect.' }
}
async function main() {
  if (manage) return showConnect()
  if (machine) {
    try {
      const response = await request(machine.origin + '/session')
      if (response.ok) return startOrca()
      return showConnect(response.status === 401 ? 'Your machine session expired. Connect again.' : 'Could not check your machine session.')
    } catch { return showConnect('Could not reach your machine. Connect again when it is available.') }
  }
  if (localStorage.getItem(ENVIRONMENT_KEY) || location.hash || ['pairing', 'pair', 'code', 'token'].some(key => params.has(key))) return startOrca()
  return showConnect()
}
main().catch(() => showConnect('Could not start Connect.'))

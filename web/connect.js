const CONNECT_ORIGIN = 'https://orca-relay.r45.qzz.io'
const MANAGED_KEY = 'orca.connect.machine.v1'
const LAST_KEY = 'orca.connect.last.v1'
const ENVIRONMENT_KEY = 'orca.web.runtimeEnvironment.v1'
const boot = document.currentScript.dataset.boot
const root = document.getElementById('root')
const params = new URLSearchParams(location.search)
let machine
try { machine = JSON.parse(localStorage.getItem(MANAGED_KEY)) } catch {}
const valid = entry => entry && typeof entry.id === 'string' && typeof entry.name === 'string' &&
  /^https:\/\/prod-[a-f0-9]{16}\.r45\.qzz\.io$/.test(entry.origin)
if (machine && !valid({name: '', ...machine})) machine = null

function request(url, options = {}) {
  return fetch(url, { credentials: 'include', signal: AbortSignal.timeout(18000), ...options })
}
function post(url, data) {
  return request(url, { method: 'POST', ...(data && {
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data)
  }) })
}
async function list() {
  const response = await request(CONNECT_ORIGIN + '/machines')
  if (response.status === 401) return null
  if (!response.ok) throw Error('Could not load linked machines.')
  return (await response.json()).filter(valid)
}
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
async function signOut() {
  const revoked = await disconnect()
  const response = await post(CONNECT_ORIGIN + '/logout').catch(() => null)
  if (!response?.ok) return show('Could not sign out from Connect. Please retry.', true)
  location.replace(revoked ? '/?signedout' : '/?unconfirmed')
}
function startOrca() {
  if (machine) {
    window.orcaConnect = {
      activeId: machine.id,
      list: async () => (await list()) || [],
      switchTo: id => {
        if (id !== machine.id) location.assign('/?machine=' + encodeURIComponent(id))
      },
      signOut
    }
  }
  root.replaceChildren()
  const script = document.createElement('script')
  script.type = 'module'
  script.src = boot
  document.head.append(script)
}
function show(message, retry = false) {
  const panel = document.createElement('main')
  panel.className = 'orca-connect'
  const title = document.createElement('h1')
  title.textContent = 'Connect to Orca'
  const status = document.createElement('p')
  status.setAttribute('role', 'status')
  status.textContent = message
  panel.append(title, status)
  function button(label, action) {
    const el = document.createElement('button')
    el.textContent = label
    el.onclick = action
    panel.append(el)
  }
  if (retry) button('Retry', () => location.reload())
  else {
    const link = document.createElement('a')
    link.href = CONNECT_ORIGIN + '/login'
    link.textContent = 'Sign in with Google'
    panel.append(link)
  }
  button('Use manual pairing', async () => {
    await disconnect()
    history.replaceState(null, '', '/')
    startOrca()
  })
  if (retry || machine) button('Sign out', signOut)
  root.replaceChildren(panel)
}
async function pair(entry) {
  const ticketResponse = await post(CONNECT_ORIGIN + '/ticket', { id: entry.id })
  if (!ticketResponse.ok) throw Error('Could not authorize the connection.')
  const { ticket } = await ticketResponse.json()
  const response = await post(entry.origin + '/pair', { ticket })
  if (!response.ok) throw Error('Machine unavailable.')
  const { pairingUrl } = await response.json()
  if (typeof pairingUrl !== 'string' || !pairingUrl.startsWith('orca://pair')) throw Error('Invalid pairing link.')
  if (machine && machine.origin !== entry.origin) await disconnect()
  localStorage.removeItem(ENVIRONMENT_KEY)
  localStorage.setItem(MANAGED_KEY, JSON.stringify(entry))
  localStorage.setItem(LAST_KEY, entry.id)
  machine = entry
  history.replaceState(null, '', '/#pairing=' + encodeURIComponent(pairingUrl))
  startOrca()
}
async function main() {
  if (params.has('signedout') || params.has('unconfirmed')) {
    history.replaceState(null, '', '/')
    return show(params.has('signedout') ? 'Signed out.' : 'Signed out. Could not confirm machine revocation.')
  }
  const target = params.get('machine')
  if (!target && !params.has('connect') && !machine && (localStorage.getItem(ENVIRONMENT_KEY) ||
      location.hash || ['pairing', 'pair', 'code', 'token'].some(key => params.has(key)))) return startOrca()
  if (machine && (!target || target === machine.id) && localStorage.getItem(ENVIRONMENT_KEY)) {
    const session = await request(machine.origin + '/session').catch(() => null)
    if (session?.ok) {
      history.replaceState(null, '', '/')
      return startOrca()
    }
  }
  const machines = await list()
  if (!machines) return show('Sign in to open your workspace.')
  if (!machines.length) return show('No linked machines. Run orca-connect link on your machine.', true)
  const preferred = target || machine?.id || localStorage.getItem(LAST_KEY)
  const candidates = machines.sort((a,b) => Number(b.id === preferred) - Number(a.id === preferred))
  const status = document.createElement('main')
  status.className = 'orca-connect'
  status.textContent = 'Opening Orca…'
  root.replaceChildren(status)
  for (const entry of candidates) {
    if (target && entry.id !== target) continue
    try { await pair(entry); return } catch {}
  }
  show('Could not reach your linked machine.', true)
}
main().catch(() => show('Could not reach Orca Connect.', true))

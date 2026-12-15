const relay = 'https://orca-relay.r45.qzz.io'
const boot = document.currentScript.dataset.boot
const root = document.getElementById('root')
const params = new URLSearchParams(location.search)
const storageKey = 'orca.web.runtimeEnvironment.v1'
const key = machine => storageKey + '.web-' + machine.id
let machines = []
let signingOut = false
let discovering
let renewing

function request(url, options = {}) {
  return fetch(url, { credentials: 'include', signal: AbortSignal.timeout(12000), ...options })
}
function post(url, data) {
  return request(url, { method: 'POST', ...(data && {
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data)
  }) })
}
function startOrca() {
  root.replaceChildren()
  const script = document.createElement('script')
  script.type = 'module'
  script.src = boot
  document.head.append(script)
}
async function signOut() {
  signingOut = true
  await Promise.allSettled([discovering, renewing])
  const responses = await Promise.allSettled([
    post(relay + '/logout'),
    ...machines.map(machine => post(machine.origin + '/logout'))
  ])
  for (const machine of machines) localStorage.removeItem(key(machine))
  if (!responses[0].value?.ok) return show('Could not sign out. Retry sign-out.', signOut)
  location.replace(responses.some(r => !r.value?.ok) ? '/?unconfirmed' : '/?signedout')
}
function show(message, retry) {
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
  if (retry) button('Retry', retry)
  else {
    const link = document.createElement('a')
    link.href = relay + '/login'
    link.textContent = 'Sign in with Google'
    panel.append(link)
  }
  if (retry !== signOut) button('Use manual pairing', startOrca)
  if (retry && retry !== signOut) button('Sign out', signOut)
  root.replaceChildren(panel)
}
async function pair(machine, attempts = 6) {
  if (signingOut) throw Error("Signing out")
  if (localStorage.getItem(key(machine))) {
    const session = await request(machine.origin + '/session')
    if (session.ok) return machine
  }
  const grant = await post(relay + '/ticket', { id: machine.id })
  if (!grant.ok) throw Error('Authorization failed')
  const { ticket } = await grant.json()
  const response = await post(machine.origin + '/pair', { ticket })
  if (response.status === 409 && attempts > 0) {
    await new Promise(resolve => setTimeout(resolve,1500))
    return pair(machine, attempts-1)
  }
  if (!response.ok) throw Error('Pairing failed')
  const { pairingUrl } = await response.json()
  if (!pairingUrl?.startsWith('orca://pair')) throw Error('Invalid pairing')
  return { ...machine, pairingUrl }
}
// Long-lived tabs can stay on the same WebSocket for months. Renew only
// after activity, so a forgotten background tab can still expire.
function renewOnActivity() {
  let next = Date.now() + 24 * 60 * 60 * 1000
  async function renew() {
    if (signingOut || Date.now() < next || document.hidden) return
    next = Date.now() + 60 * 60 * 1000
    try {
      const response = await request(relay + '/machines')
      if (!response.ok) return
      await Promise.allSettled(machines.map(m => request(m.origin + '/session')))
      next = Date.now() + 24 * 60 * 60 * 1000
    } catch { /* Retry on later activity if the network is down. */ }
  }
  const trigger = () => {
    if (!renewing) renewing = renew().finally(() => { renewing = undefined })
  }
  for (const event of ['pointerdown','keydown','focus']) window.addEventListener(event, trigger)
  document.addEventListener('visibilitychange',trigger)
}
function validMachines(rows) {
  return rows.filter(m => typeof m.id === 'string' && typeof m.name === 'string' &&
    /^https:\/\/prod-[a-f0-9]{16}\.r45\.qzz\.io$/.test(m.origin))
}
function watchCatalog(results) {
  const retry = new Set(machines.filter((_,i) => results[i].status === 'rejected').map(m => m.id))
  async function refresh() {
    if (document.hidden || signingOut) return
    try {
      const response = await request(relay + '/catalog', {cache:'no-store'})
      if (!response.ok) return response.status === 401 ? 'expired' : 'failed'
      const next = validMachines(await response.json())
      const added = next.filter(m => retry.has(m.id) || !machines.some(old => old.id === m.id))
      if (!added.length && JSON.stringify(next) === JSON.stringify(machines)) return
      if (signingOut) return
      const paired = await Promise.allSettled(added.map(m => pair(m)))
      const updates = new Map()
      paired.forEach((result,i) => {
        const id = added[i].id
        if (result.status === 'fulfilled') {
          retry.delete(id)
          updates.set(id,result.value)
        } else retry.add(id)
      })
      for (const old of machines) if (!next.some(m => m.id === old.id)) localStorage.removeItem(key(old))
      machines = next
      window.orcaConnect.machines = next.map(m => updates.get(m.id) || m)
      window.dispatchEvent(new Event('orca-connect-catalog'))
      if (paired.some(result => result.status === 'rejected')) return 'partial'
    } catch { return 'failed' }
  }
  const trigger = () => {
    if (!discovering) discovering = refresh().finally(() => { discovering = undefined })
    return discovering
  }
  setInterval(trigger,20000)
  document.addEventListener('visibilitychange',trigger)
  return trigger
}
async function main() {
  if (params.has('signedout') || params.has('unconfirmed')) {
    history.replaceState(null, '', '/')
    return show(params.has('signedout') ? 'Signed out.' : 'Signed out. Some machines could not confirm revocation.')
  }
  if (location.hash || ['pairing','pair','code','token'].some(key => params.has(key))) return startOrca()
  if (localStorage.getItem('orca.connect.machine.v1')) {
    localStorage.removeItem(storageKey)
    localStorage.removeItem('orca.connect.machine.v1')
    localStorage.removeItem('orca.connect.last.v1')
  }
  const response = await request(relay + '/machines')
  if (response.status === 401) {
    if (localStorage.getItem(storageKey)) return startOrca()
    return show('Sign in to open your workspace.')
  }
  if (!response.ok) throw Error('Failed to load links')
  machines = validMachines(await response.json())
  const results = await Promise.allSettled(machines.map(m => pair(m)))
  renewOnActivity()
  window.orcaConnect = {
    machines: results.map((result,i) => result.status === 'fulfilled' ? result.value : machines[i]),
    profile: async () => {
      const res = await request(relay + '/account')
      if (!res.ok) throw Error('Could not load account')
      return res.json()
    },
    refresh: watchCatalog(results),
    signOut
  }
  startOrca()
}
main().catch(() => show('Could not reach Orca Connect.', () => location.reload()))

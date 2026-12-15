import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import {readFileSync} from 'node:fs'

const script = readFileSync(new URL('../../web/connect.js',import.meta.url),'utf8')
const machine = {id:'1',name:'one',origin:'https://prod-aaaaaaaaaaaaaaaa.r45.qzz.io'}
const tick = () => new Promise(resolve => setImmediate(resolve))
async function boot(fetch) {
  let refresh
  const events = []
  const window = {addEventListener(){},dispatchEvent(event){events.push(event.type)}}
  const document = {
    hidden:false,currentScript:{dataset:{}},getElementById:()=>({replaceChildren(){}}),
    createElement:()=>({}),head:{append(){}},addEventListener(){}
  }
  const storage = {'orca.web.runtimeEnvironment.v1.web-1':'cached'}
  vm.runInNewContext(script, {
    window,document,URLSearchParams,Event,AbortSignal,fetch,
    localStorage:{getItem:key=>storage[key],removeItem:key=>delete storage[key]},
    location:{search:'',replace(){}},setInterval(fn){refresh=fn}
  })
  await tick()
  assert.ok(window.orcaConnect)
  return {connect:window.orcaConnect,refresh,events}
}
test('an offline cached machine rejoins after its previous session expired',async()=>{
  let online=false
  const {connect,refresh,events}=await boot(async url=>{
    if (url.endsWith('/session')) {
      if (!online) throw Error('offline')
      return new Response(null,{status:401})
    }
    if (url.endsWith('/ticket')) return Response.json({ticket:'ok'})
    if (url.endsWith('/pair')) return Response.json({pairingUrl:'orca://pair?code=test'})
    return Response.json([machine])
  })
  online=true
  refresh()
  await tick()
  assert.equal(connect.machines[0].pairingUrl,'orca://pair?code=test')
  assert.deepEqual(events,['orca-connect-catalog'])
})
test('sign-out waits for new device pairing and logs out the new session', async()=>{
  const calls=[]
  let complete
  const {connect,refresh}=await boot(async url=>{
    calls.push(url)
    if (url.endsWith('/machines')) return Response.json([])
    if (url.endsWith('/catalog')) return Response.json([machine])
    if (url.endsWith('/session')) return new Response(null,{status:401})
    if (url.endsWith('/ticket')) return Response.json({ticket:'ok'})
    if (url.endsWith('/pair')) return new Promise(resolve=>{complete=resolve})
    return Response.json({})
  })
  refresh()
  await tick()
  const out=connect.signOut()
  complete(Response.json({pairingUrl:'orca://pair?code=test'}))
  await out
  assert.ok(calls.includes(machine.origin+'/logout'))
})

test('manual refresh shares polling work and pairs only new machines without a page reload', async () => {
  const second = {id:'2',name:'two',origin:'https://prod-2222222222222222.r45.qzz.io'}
  const calls = []
  const {connect,refresh,events} = await boot(async url => {
    calls.push(url)
    if (url.endsWith('/machines')) return Response.json([machine])
    if (url.endsWith('/catalog')) return Response.json([machine,second])
    if (url.endsWith('/session')) return Response.json({})
    if (url.endsWith('/ticket')) return Response.json({ticket:'ok'})
    if (url === second.origin+'/pair') return Response.json({pairingUrl:'orca://pair?code=two'})
    throw Error('Unexpected request')
  })
  await Promise.all([refresh(),connect.refresh()])
  assert.equal(calls.filter(url=>url.endsWith('/catalog')).length,1)
  assert.equal(connect.machines[1].pairingUrl,'orca://pair?code=two')
  assert.deepEqual(events,['orca-connect-catalog'])
  await connect.refresh()
  assert.equal(calls.filter(url=>url.endsWith('/pair')).length,1)
})
test('manual refresh preserves the list on failure and can be retried', async () => {
  let status = 503
  const {connect} = await boot(async url => {
    if (url.endsWith('/machines')) return Response.json([machine])
    if (url.endsWith('/session')) return Response.json({})
    return Response.json([], {status})
  })
  assert.equal(await connect.refresh(),'failed')
  status = 401
  assert.equal(await connect.refresh(),'expired')
  assert.equal(connect.machines[0].id,machine.id)
  status = 200
  await connect.refresh()
  assert.equal(connect.machines.length,0)
})

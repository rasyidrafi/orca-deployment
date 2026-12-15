// Replace only Cloudflare's HTTPS transport inside the isolated Docker test network.
import http from 'node:http'
import https from 'node:https'
function route(url) {
  const parsed = new URL(url)
  const host = {'orca-relay.r45.qzz.io':'relay:8080','prod-aaaaaaaaaaaaaaaa.r45.qzz.io':'alpha:6772','prod-bbbbbbbbbbbbbbbb.r45.qzz.io':'beta:6772'}[parsed.hostname]
  if (!host) throw Error('Unrecognized test host')
  return 'http://'+host+parsed.pathname
}
const native = globalThis.fetch
globalThis.fetch = (url, options) => native(route(url),options)
https.request = (url, options) => http.request(route(url),options)
import net from 'node:net'
if (process.argv[1].endsWith('/server.mjs')) {
  net.createServer(client => {
    const remote = net.connect(6770,'127.0.0.1')
    client.on('error',()=>remote.destroy())
    remote.on('error',()=>client.destroy())
    client.pipe(remote).pipe(client)
  }).listen(6772)
}

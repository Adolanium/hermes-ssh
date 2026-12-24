const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { test } = require('node:test')

const FILES = ['plugin.js', 'catalog/desktop/plugin.js']
const LOCAL = { connectionId: 'local', profile: 'default', targetProfile: 'default', primary: true }
const REMOTE = { connectionId: 'remote-1', profile: 'default', targetProfile: 'default' }

function atom(value) {
  return { get: () => value, set: next => { value = next }, listen: () => () => {} }
}

// `routes` is what the app's connection registry holds; null is an app without one.
function load(file, { routes, connectionId = null }) {
  const source = fs.readFileSync(path.join(__dirname, file), 'utf8')
    .replace(/^import .*$/gm, '')
    .replace('export default {', 'const plugin = {')
    .replace('export const __test', 'const __test')
  const world = { routes, calls: [], navigated: [] }
  const reply = (route, method, params) => {
    world.calls.push({ route, method, params })
    return { code: 0, stdout: 'ssh-ed25519 AAAA test' }
  }
  const host = {
    state: { connectionId: atom(connectionId), profile: atom('default'), focusedSessionOwner: atom(null) },
    profileRoutes: async () => {
      if (!world.routes) throw new Error('Hermes Desktop connection routing unavailable')
      return world.routes
    },
    requestProfile: async (route, method, params) => reply(route, method, params),
    request: async (method, params) => reply(null, method, params),
    navigate: to => world.navigated.push(to),
    newChat: () => {}
  }
  const sdk = {
    host, atom, useValue: store => store.get(),
    ROUTES_AREA: 'routes', SIDEBAR_NAV_AREA: 'nav', PALETTE_AREA: 'palette',
    COMPOSER_AREAS: { middleware: 'composer.middleware' }
  }
  const { plugin, __test } = vm.runInNewContext(`${source}\n;({ plugin, __test })`, {
    sdk, console, crypto, setTimeout, clearTimeout, requestAnimationFrame: () => {}
  })
  const saved = new Map()
  const contributions = []
  plugin.register({
    storage: { get: (key, fallback) => saved.get(key) ?? fallback, set: (key, value) => saved.set(key, value) },
    registerMany: list => contributions.push(...list),
    register: item => contributions.push(item),
    onDispose: () => {}
  })
  const command = contributions.find(item => item.area === 'composer.middleware')
  return { world, host, saved, api: __test.api, state: __test.state, command: command?.data.handler }
}

const machine = { name: 'my-pi', host: 'pi.lan', user: 'pi' }
const plain = value => JSON.parse(JSON.stringify(value))

for (const file of FILES) {
  test(`${file}: /ssh uses a remote gateway that connects after the plugin loads`, async () => {
    const app = load(file, { routes: [LOCAL] })
    assert.ok(app.command, '/ssh is registered at load')
    await new Promise(resolve => setImmediate(resolve))

    app.world.routes = [LOCAL, REMOTE]
    app.host.state.connectionId.set('remote-1')

    await app.api('save', machine)
    await app.api('public-key', { path: '/home/me/.ssh/id' })
    assert.ok(app.world.calls.length)
    assert.ok(app.world.calls.every(call => call.route?.connectionId === 'remote-1'))
    assert.deepEqual([...app.saved.keys()].filter(key => key.startsWith('machines:')), ['machines:["remote-1","default"]'])

    assert.equal(await app.command({ text: '/ssh' }), null)
    assert.deepEqual(plain(app.state.get().machines.map(m => m.name)), ['my-pi'])
    assert.equal(app.state.get().error, '')
  })

  test(`${file}: /ssh typed before the gateway is there is kept from the model, and works later`, async () => {
    const app = load(file, { routes: [] })
    assert.equal(await app.command({ text: '/ssh' }), null)
    assert.match(app.state.get().error, /can't reach the Hermes host/)

    app.world.routes = [REMOTE]
    app.host.state.connectionId.set('remote-1')
    assert.equal(await app.command({ text: '/ssh' }), null)
    assert.equal(app.state.get().error, '')
  })

  test(`${file}: /ssh follows the window to another gateway`, async () => {
    const app = load(file, { routes: [LOCAL, REMOTE], connectionId: 'local' })
    await app.api('save', machine)
    app.host.state.connectionId.set('remote-1')
    assert.deepEqual(plain((await app.api('list')).machines), [])
    app.host.state.connectionId.set('local')
    assert.equal((await app.api('list')).machines.length, 1)
  })

  test(`${file}: the Webapp finds the gateway that serves it once its socket is open`, async () => {
    const app = load(file, { routes: [] })
    assert.ok(app.command, '/ssh is registered at load')
    await new Promise(resolve => setImmediate(resolve))
    // The Webapp lists only the profiles its socket reaches, all under `local`.
    app.world.routes = [{ connectionId: 'local', profile: 'default', targetProfile: 'default' }]
    await app.api('public-key', { path: '/home/me/.ssh/id' })
    assert.ok(app.world.calls.length)
    assert.ok(app.world.calls.every(call => call.route?.connectionId === 'local'))
    assert.equal(await app.command({ text: '/ssh' }), null)
    assert.equal(app.state.get().error, '')
  })

  test(`${file}: without a connection registry the window's own gateway is used`, async () => {
    const app = load(file, { routes: null })
    assert.ok(app.command, '/ssh is registered at load')
    await app.api('public-key', { path: '/home/me/.ssh/id' })
    assert.ok(app.world.calls.length)
    assert.ok(app.world.calls.every(call => call.route === null))
    assert.equal(await app.command({ text: '/ssh' }), null)
    assert.equal(app.state.get().error, '')
    assert.deepEqual(plain(await app.command({ text: 'hello' })), { text: 'hello' })
  })
}

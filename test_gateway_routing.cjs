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
// Just enough of React to click through the setup panel.
function renderer() {
  const slots = [], effects = []
  let at = 0
  const slot = initial => {
    const i = at++
    if (!(i in slots)) slots[i] = initial()
    return i
  }
  const element = (type, props) => ({ type, props: props || {} })
  const find = (node, match) => {
    if (Array.isArray(node)) return node.map(child => find(child, match)).find(Boolean)
    if (!node || typeof node !== 'object') return
    return match(node) ? node : find(node.props?.children, match)
  }
  return {
    globals: {
      jsx: element, jsxs: element,
      useState: initial => { const i = slot(() => initial); return [slots[i], next => { slots[i] = next }] },
      useRef: initial => slots[slot(() => ({ current: initial }))],
      useEffect: (run, deps) => { const i = slot(() => null); if (!slots[i]) { slots[i] = deps; effects.push(run) } }
    },
    mount(Component, props) {
      const render = () => { at = 0; const tree = Component(props); effects.splice(0).forEach(run => run()); return tree }
      render()
      return { find: match => find(render(), match) }
    }
  }
}
const settle = () => new Promise(resolve => setTimeout(resolve, 20))

function load(file, { routes, connectionId = null, sessionId = null, owner = null, shellExec, onCall }) {
  const source = fs.readFileSync(path.join(__dirname, file), 'utf8')
    .replace(/^import .*$/gm, '')
    .replace('export default {', 'const plugin = {')
    .replace('export const __test', 'const __test')
  const world = { routes, calls: [], navigated: [], opened: [] }
  const reply = (route, method, params) => {
    world.calls.push({ route, method, params })
    onCall?.({ route, method, params })
    if (method === 'profiles.create') { world.created = params.name; return { ok: true } }
    if (shellExec) return shellExec(params)
    return { code: 0, stdout: 'ssh-ed25519 AAAA test' }
  }
  const host = {
    state: { connectionId: atom(connectionId), profile: atom('default'), focusedSessionOwner: atom(owner), focusedSessionId: atom(sessionId) },
    profileRoutes: async () => {
      if (!world.routes) throw new Error('Hermes Desktop connection routing unavailable')
      return world.routes
    },
    requestProfile: async (route, method, params) => reply(route, method, params),
    request: async (method, params) => reply(null, method, params),
    navigate: to => world.navigated.push(to),
    newChat: route => world.opened.push(route)
  }
  const sdk = {
    host, atom, useValue: store => store.get(),
    ROUTES_AREA: 'routes', SIDEBAR_NAV_AREA: 'nav', PALETTE_AREA: 'palette',
    COMPOSER_AREAS: { middleware: 'composer.middleware' }
  }
  const ui = renderer()
  const { plugin, __test } = vm.runInNewContext(`${source}\n;({ plugin, __test })`, {
    ...ui.globals, sdk, console, crypto, setTimeout, clearTimeout, requestAnimationFrame: () => {}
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
  return { ui, world, host, saved, api: __test.api, connect: __test.connect, Setup: __test.Setup, state: __test.state, command: command?.data.handler }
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

  // Hermes 1.0.6 and later: a command runs for one chat.
  const scoped = params => {
    if (!params.session_id) throw new Error('invalid_params')
    return { code: 0, stdout: 'ssh-ed25519 AAAA test' }
  }

  test(`${file}: shell commands carry the focused chat`, async () => {
    const app = load(file, { routes: [LOCAL], sessionId: 'chat-1', shellExec: scoped })
    assert.equal(await app.api('public-key', { path: '/home/me/.ssh/id' }), 'ssh-ed25519 AAAA test')
    assert.ok(app.world.calls.every(call => call.params.session_id === 'chat-1'))
  })

  test(`${file}: without a chat the reason is given`, async () => {
    const app = load(file, { routes: [LOCAL], shellExec: scoped })
    await assert.rejects(app.api('public-key', { path: '/home/me/.ssh/id' }), /only from an open chat/)
  })

  test(`${file}: an older gateway that refuses a session is asked without one`, async () => {
    const app = load(file, { routes: [LOCAL], sessionId: 'chat-1', shellExec: params => {
      if ('session_id' in params) throw new Error('invalid params: extra_forbidden')
      return { code: 0, stdout: 'ssh-ed25519 AAAA test' }
    } })
    assert.equal(await app.api('public-key', { path: '/home/me/.ssh/id' }), 'ssh-ed25519 AAAA test')
  })

  test(`${file}: any other refusal is passed on, not retried`, async () => {
    const app = load(file, { routes: [LOCAL], sessionId: 'chat-1', shellExec: () => { throw new Error('permission_denied') } })
    await assert.rejects(app.api('public-key', { path: '/home/me/.ssh/id' }), /permission_denied/)
    assert.equal(app.world.calls.length, 1)
  })

  test(`${file}: a chat that is itself an SSH workspace is explained`, async () => {
    const app = load(file, { routes: [LOCAL], sessionId: 'chat-1', shellExec: () => { throw new Error('unsupported_terminal_backend') } })
    await assert.rejects(app.api('public-key', { path: '/home/me/.ssh/id' }), /already works on another machine/)
  })

  test(`${file}: a new workspace opens once the gateway serves its profile`, async () => {
    const app = load(file, { routes: [LOCAL], sessionId: 'chat-1', shellExec: params => ({ code: 0, stdout: /bash/.test(params.command) ? '/home/pi' : '' }) })
    const saved = await app.api('save', machine)
    await app.api('trust', { token: saved.id })
    setTimeout(() => { app.world.routes = [LOCAL, { ...LOCAL, primary: false, profile: app.world.created }] }, 200)
    assert.equal(await app.command({ text: '/ssh my-pi' }), null)
    assert.equal(app.state.get().error, '')
    assert.deepEqual(app.world.opened.map(route => route.profile), [app.world.created])
  })

  // One operation stays on the gateway, profile and chat it started with.
  const remoteChat = { sessionId: 'chat-r', owner: { connectionId: 'remote-1', profile: 'default' } }
  const answer = params => ({ code: 0, stdout: /ssh-keygen|mkdir|%OS%/.test(params.command) ? '' : /cat /.test(params.command) ? 'ssh-ed25519 AAAA test' : '/home/pi' })
  const focusLocal = app => {
    app.host.state.focusedSessionOwner.set({ connectionId: 'local', profile: 'default' })
    app.host.state.connectionId.set('local')
    app.host.state.focusedSessionId.set('chat-l')
  }
  const keys = (app, prefix) => [...app.saved.keys()].filter(key => key.startsWith(prefix))
  const trusted = async app => {
    const saved = await app.api('save', machine)
    return app.api('trust', { token: saved.id })
  }

  test(`${file}: focus moving during /ssh changes neither its host, its chat nor its workspace`, async () => {
    const app = load(file, { routes: [LOCAL, REMOTE], ...remoteChat, shellExec: answer, onCall: call => {
      focusLocal(app)
      if (call.method === 'cli.exec') app.world.routes = [LOCAL, REMOTE, { ...LOCAL, profile: app.world.created }, { ...REMOTE, profile: app.world.created }]
    } })
    await trusted(app)
    assert.equal(await app.command({ text: '/ssh my-pi' }), null)
    assert.equal(app.state.get().error, '')
    assert.deepEqual(app.world.calls.map(call => call.method), ['shell.exec', 'shell.exec', 'shell.exec', 'profiles.create', 'cli.exec'])
    assert.ok(app.world.calls.every(call => call.route?.connectionId === 'remote-1'))
    assert.ok(app.world.calls.filter(call => call.method === 'shell.exec').every(call => call.params.session_id === 'chat-r'))
    assert.deepEqual(app.world.opened.map(route => route.connectionId), ['remote-1'])
    assert.deepEqual(keys(app, 'machines:'), ['machines:["remote-1","default"]'])
  })

  test(`${file}: /ssh is bound before opening its page moves focus`, async () => {
    const app = load(file, { routes: [LOCAL, REMOTE], ...remoteChat, shellExec: answer })
    await app.api('save', machine)
    app.host.navigate = () => focusLocal(app)
    assert.equal(await app.command({ text: '/ssh' }), null)
    assert.deepEqual(plain(app.state.get().machines.map(m => m.name)), ['my-pi'])
  })

  test(`${file}: focus moving while the route is looked up does not redirect the operation`, async () => {
    const app = load(file, { routes: [LOCAL, REMOTE], ...remoteChat, shellExec: answer })
    const pending = app.api('keygen', { confirm_unencrypted: true })
    focusLocal(app)
    await pending
    assert.ok(app.world.calls.every(call => call.route.connectionId === 'remote-1' && call.params.session_id === 'chat-r'))
    assert.deepEqual(keys(app, 'keys:'), ['keys:["remote-1","default"]'])
  })

  test(`${file}: a profile change during an operation does not move it`, async () => {
    const work = { ...LOCAL, primary: false, profile: 'work', targetProfile: 'work' }
    const app = load(file, { routes: [LOCAL, work], sessionId: 'chat-1', owner: { connectionId: 'local', profile: 'work' }, shellExec: answer, onCall: () => focusLocal(app) })
    await app.api('keygen', { confirm_unencrypted: true })
    assert.ok(app.world.calls.every(call => call.route.profile === 'work'))
    assert.deepEqual(keys(app, 'keys:'), ['keys:["local","work"]'])
  })

  test(`${file}: an operation stops when its route goes away`, async () => {
    const app = load(file, { routes: [LOCAL, REMOTE], ...remoteChat, shellExec: answer, onCall: () => {
      focusLocal(app)
      app.world.routes = [LOCAL]
    } })
    const m = await trusted(app)
    await app.connect(m)
    assert.match(app.state.get().error, /no longer available, so it stopped/)
    assert.equal(app.world.calls.length, 1)
    assert.deepEqual(app.world.opened, [])
    assert.equal(app.state.get().busy, '')
  })

  test(`${file}: a route that now serves another profile is not the original route`, async () => {
    const app = load(file, { routes: [LOCAL, REMOTE], ...remoteChat, shellExec: answer, onCall: () => {
      app.world.routes = [LOCAL, { ...REMOTE, targetProfile: 'other' }]
    } })
    await assert.rejects(app.api('keygen', { confirm_unencrypted: true }), /no longer available/)
    assert.equal(app.world.calls.length, 1)
  })

  test(`${file}: losing the route while waiting for the workspace opens nothing`, async () => {
    const app = load(file, { routes: [LOCAL, REMOTE], ...remoteChat, shellExec: answer, onCall: call => {
      if (call.method === 'cli.exec') setTimeout(() => { app.world.routes = [LOCAL, { ...LOCAL, profile: app.world.created }] }, 100)
    } })
    await app.connect(await trusted(app))
    assert.match(app.state.get().error, /no longer available/)
    assert.deepEqual(app.world.opened, [])
  })

  test(`${file}: a chat whose host has no route never uses the window's host`, async () => {
    const app = load(file, { routes: [LOCAL], connectionId: 'local', ...remoteChat, shellExec: answer })
    await assert.rejects(app.api('public-key', { path: '/home/me/.ssh/id' }), /can't reach the Hermes host/)
    app.world.routes = null
    await assert.rejects(app.api('public-key', { path: '/home/me/.ssh/id' }), /can't reach the Hermes host/)
    assert.equal(app.world.calls.length, 0)
  })

  test(`${file}: without a registry an operation stops when the window changes gateway`, async () => {
    const app = load(file, { routes: null, connectionId: 'a', sessionId: 'chat-1', shellExec: answer, onCall: () => app.host.state.connectionId.set('b') })
    await assert.rejects(app.api('keygen', { confirm_unencrypted: true }), /no longer available/)
    assert.equal(app.world.calls.length, 1)
    assert.deepEqual(keys(app, 'keys:'), [])
  })

  const submit = async panel => {
    panel.find(node => node.type === 'form').props.onSubmit({ preventDefault() {} })
    await settle()
  }
  const problem = panel => panel.find(node => node.props.error === true)?.props.children

  test(`${file}: a setup step keeps its host while focus moves, and a later step does not switch`, async () => {
    const app = load(file, { routes: [LOCAL, REMOTE], ...remoteChat, shellExec: answer, onCall: () => focusLocal(app) })
    const m = await trusted(app)
    const panel = app.ui.mount(app.Setup, { selected: m, onClose() {} })
    await settle()
    await submit(panel)
    assert.equal(problem(panel), undefined)
    assert.equal(app.world.calls.length, 3)
    assert.ok(app.world.calls.every(call => call.route.connectionId === 'remote-1' && call.params.session_id === 'chat-r'))
    assert.deepEqual(keys(app, 'machines:'), ['machines:["remote-1","default"]'])

    // Focus is on the local host now, so going on would mix two hosts.
    panel.find(node => node.props.children === 'Edit details').props.onClick()
    await submit(panel)
    assert.match(problem(panel), /started on another Hermes host/)
    assert.equal(app.world.calls.length, 3)
  })

  test(`${file}: a setup step uses a chat opened after the panel, on the same host`, async () => {
    const app = load(file, { routes: [LOCAL, REMOTE], ...remoteChat, shellExec: answer })
    const m = await trusted(app)
    const panel = app.ui.mount(app.Setup, { selected: m, onClose() {} })
    await settle()
    app.host.state.focusedSessionId.set('chat-r2')
    await submit(panel)
    assert.equal(problem(panel), undefined)
    assert.ok(app.world.calls.length && app.world.calls.every(call => call.params.session_id === 'chat-r2'))
  })
}

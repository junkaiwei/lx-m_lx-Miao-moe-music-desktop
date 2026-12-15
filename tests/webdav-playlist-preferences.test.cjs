const assert = require('node:assert/strict')
const { test } = require('node:test')
const createLoader = require('./helpers/load-typescript.cjs')

const backup = (entries, selection = {}) => ({ type: 'lx-platform-playlist-preferences', version: 1, selection, entries })
const prefs = [
  { source: 'tx', remoteId: '21', autoUpdate: true, writeback: { enabled: true, ownerId: '7' } },
  { source: 'kg', remoteId: '31', autoUpdate: false },
  { source: 'wy', remoteId: '41', autoUpdate: false, writeback: { enabled: false, ownerId: '8' } },
]

test('WebDAV stores pending before applying, preserves remaining entries, and only writes its own validated file', async t => {
  const saved = new Map()
  const store = { get: key => saved.get(key), set: async(key, value) => { saved.set(key, value) } }
  const writes = []
  let remote = { content: JSON.stringify(backup(prefs, { tx: { mode: 'include', ids: ['21'] } })), etag: '"current"' }
  const load = createLoader({
    '@main/utils/store': () => store,
    './client': { createClient: (config, file) => {
      assert.equal(config.directory, 'LX_Music')
      assert.equal(file, 'platform_playlist_preferences.v1.json')
      return { identity: config.url + ':' + config.username + ':' + config.directory, read: async() => remote, write: async(data, previous) => { writes.push({ data, previous }) } }
    } },
  })
  const settings = global.lx
  global.lx = { appSetting: { 'sync.webdav.enable': true, 'sync.webdav.playlistsDirectory': 'LX_Music', 'sync.webdav.url': 'https://dav.example', 'sync.webdav.username': 'account-a' } }
  t.after(() => { global.lx = settings })
  const { runWebDAVPlaylistPreferences: run } = load('src/main/modules/webdav/playlistPreferences.ts')
  const pending = await run({ action: 'download' })
  assert.equal(pending.data.entries.length, 3)
  assert.deepEqual(await run({ action: 'pending' }), pending)
  global.lx.appSetting['sync.webdav.username'] = 'account-b'
  assert.equal(await run({ action: 'pending' }), undefined)
  await assert.rejects(run({ action: 'finish', revision: pending.revision, selectionApplied: true, applied: ['tx:21'] }), /local_changed/)
  await assert.rejects(run({ action: 'saveSelection', revision: pending.revision, previous: '{}', selection: '{}' }), /local_changed/)
  await assert.rejects(run({ action: 'saveAutoUpdate', revision: pending.revision, data: {} }), /local_changed/)
  const other = await run({ action: 'download' })
  assert.notEqual(other.revision, pending.revision)
  assert.equal((await run({ action: 'pending' })).revision, other.revision)
  global.lx.appSetting['sync.webdav.username'] = 'account-a'
  assert.deepEqual(await run({ action: 'pending' }), pending)
  await assert.rejects(run({ action: 'upload', explicitAutoUpdate: ['wy:41'], data: backup(prefs) }), /local_changed/)
  await assert.rejects(run({ action: 'download' }), /local_changed/)
  await assert.rejects(run({ action: 'finish', revision: 'outdated', selectionApplied: true, applied: ['tx:21'] }), /local_changed/)
  await run({ action: 'finish', revision: pending.revision, selectionApplied: true, applied: ['tx:21'] })
  const waiting = await run({ action: 'pending' })
  assert.deepEqual(waiting.data.selection, {})
  assert.deepEqual(waiting.data.entries, prefs.slice(1))
  assert.equal(writes.length, 0)
  await run({ action: 'finish', revision: waiting.revision, selectionApplied: false, applied: ['kg:31', 'wy:41'] })
  await assert.rejects(run({ action: 'upload', explicitAutoUpdate: ['wy:41'], data: backup([]) }), /empty_selection/)
  await run({ action: 'upload', explicitAutoUpdate: ['wy:41'], data: backup([
    { source: 'tx', remoteId: '21', autoUpdate: false },
    { ...prefs[2], autoUpdate: true },
  ]) })
  assert.equal(writes[0].previous, remote)
  assert.deepEqual(JSON.parse(writes[0].data), backup([prefs[0], prefs[1], { ...prefs[2], autoUpdate: true }], { tx: { mode: 'include', ids: ['21'] } }))
  await assert.rejects(run({ action: 'upload', explicitAutoUpdate: [], data: backup([
    { ...prefs[2], writeback: { enabled: true, ownerId: '9' } },
  ]) }), /conflict/)
  assert.equal(writes.length, 1)
  remote = { content: '{"version":2}', etag: '"invalid"' }
  await assert.rejects(run({ action: 'upload', explicitAutoUpdate: ['wy:41'], data: backup(prefs) }), /invalid_data/)
  assert.equal(writes.length, 1)
})

test('restore applies deliberate false, keeps other source selection, and preserves missing or mismatched entries', async() => {
  const lists = [
    { id: 'qq', source: 'tx', sourceListId: '21' },
    { id: '163', source: 'wy', sourceListId: '41' },
  ]
  const settings = { 'sync.platform.selection': '{"kw":{"mode":"exclude","ids":["90"]}}' }
  const changes = []
  const actions = []
  const restoreCalls = []
  const load = createLoader({
    '@renderer/store/list/listManage/state': { userLists: lists },
    '@renderer/store/setting': { appSetting: settings },
    './ipc': {
      runWebDAVPlaylistPreferences: async action => {
        if (action.action === 'saveSelection') settings['sync.platform.selection'] = action.selection
        else actions.push(action)
      },
    },
    './data': { setListAutoUpdate: async(...args) => changes.push(args) },
    './playlistWriteback': { setPlaylistWriteback: async(...args) => { restoreCalls.push(args); if (args[0] === 'qq') throw Error('owner') } },
  })
  const { applyPlaylistPreferences } = load('src/renderer/utils/webdavPlaylistPreferences.ts')
  const result = await applyPlaylistPreferences({ revision: 'test', data: backup(prefs, { tx: { mode: 'all', ids: [] } }) })
  assert.deepEqual(result, { restored: 1, pending: 2, selectionPending: false })
  assert.deepEqual(changes.map(([id, enabled, restore]) => [id, enabled, restore.revision]), [['163', false, 'test']])
  assert.deepEqual(restoreCalls[1].slice(0, 2), ['163', false])
  const { check, ...target } = restoreCalls[1][2]
  assert.equal(typeof check, 'function')
  assert.deepEqual(target, { source: 'wy', remoteId: '41', ownerId: '8' })
  assert.deepEqual(JSON.parse(settings['sync.platform.selection']), { kw: { mode: 'exclude', ids: ['90'] }, tx: { mode: 'all', ids: [] } })
  assert.deepEqual(actions, [{ action: 'finish', revision: 'test', selectionApplied: true, applied: ['wy:41'] }])
})

test('backup writes only portable fields, including false defaults for untouched lists', async() => {
  const actions = []
  const load = createLoader({
    '@renderer/store/list/listManage/state': { userLists: [
      { id: 'qq', source: 'tx', sourceListId: '21', name: 'not portable' },
      { id: 'kg', source: 'kg', sourceListId: '31' },
      { id: 'chart', source: 'tx', sourceListId: 'board__123' },
    ] },
    '@renderer/store/setting': { appSetting: { 'sync.platform.selection': '{"tx":{"mode":"include","ids":["21"]}}', 'cookie.tx': 'fixture secret' } },
    './ipc': { runWebDAVPlaylistPreferences: async action => { actions.push(action) } },
    './data': { getListUpdateInfo: async() => ({ qq: { isAutoUpdate: true, updateTime: 1234 } }) },
    './playlistWriteback': { getPlaylistWritebackPreference: async id => id === 'qq'
      ? { enabled: false, ownerId: '7', local: {}, remote: {}, inFlight: {}, lastSuccess: 1234 }
      : undefined },
  })
  await load('src/renderer/utils/webdavPlaylistPreferences.ts').uploadPlaylistPreferences()
  assert.deepEqual(actions, [{
    action: 'upload',
    explicitAutoUpdate: ['tx:21'],
    data: backup([
      { source: 'tx', remoteId: '21', autoUpdate: true, writeback: { enabled: false, ownerId: '7' } },
      { source: 'kg', remoteId: '31', autoUpdate: false },
    ], { tx: { mode: 'include', ids: ['21'] } }),
  }])
})


test('renderer aborts old pending work if WebDAV settings change while ownership is being verified', async() => {
  const settings = { 'sync.webdav.username': 'account-a', 'sync.platform.selection': '{}' }
  const operations = []
  let opened, verify
  const started = new Promise(resolve => { opened = resolve })
  const verification = new Promise(resolve => { verify = resolve })
  const load = createLoader({
    '@renderer/store/list/listManage/state': { userLists: [{ id: 'qq', source: 'tx', sourceListId: '21' }] },
    '@renderer/store/setting': { appSetting: settings },
    './ipc': { runWebDAVPlaylistPreferences: async action => {
      operations.push(action.action)
      if (action.action === 'pending') return { revision: 'from-a', data: backup([prefs[0]]) }
    } },
    './data': { setListAutoUpdate: async() => assert.fail('old autoUpdate must not be stored') },
    './playlistWriteback': { setPlaylistWriteback: async(_id, _enable, expected) => {
      expected.check()
      opened()
      await verification
      expected.check()
      assert.fail('old binding must not be installed')
    } },
  })
  const result = load('src/renderer/utils/webdavPlaylistPreferences.ts').restorePlaylistPreferences(true)
  await started
  settings['sync.webdav.username'] = 'account-b'
  verify()
  await assert.rejects(result, error => error.code === 'local_changed')
  assert.deepEqual(operations, ['pending'])
})

for (const action of ['saveSelection', 'saveAutoUpdate']) {
  test(`main rejects queued ${action} if the DAV connection changes before disk mutation`, async t => {
    let entered, proceed
    const blocked = new Promise(resolve => { entered = resolve })
    const resume = new Promise(resolve => { proceed = resolve })
    const pendingData = new Map()
    const profile = { 'sync.webdav.enable': true, 'sync.webdav.url': 'https://dav.example', 'sync.webdav.username': 'a', 'sync.webdav.playlistsDirectory': 'LX_Music', 'sync.platform.selection': '{}' }
    const previous = global.lx
    global.lx = {
      appSetting: profile,
      event_app: { update_config: async(_value, guard) => {
        entered()
        await resume
        assert.equal(guard(profile), false)
        return false
      } },
    }
    t.after(() => { global.lx = previous })
    const store = name => name === 'webdav' ? {
      get: key => pendingData.get(key), set: async(key, value) => { pendingData.set(key, value) },
    } : {
      update: async transform => {
        entered()
        await resume
        const previousData = { untouched: true }
        assert.equal(transform(previousData), previousData)
      },
    }
    const load = createLoader({
      '@main/utils/store': store,
      './client': { createClient: config => ({
        identity: config.url + ':' + config.username,
        read: async() => ({ content: JSON.stringify(backup(prefs)) }),
      }) },
    })
    const { runWebDAVPlaylistPreferences: run } = load('src/main/modules/webdav/playlistPreferences.ts')
    const pending = await run({ action: 'download' })
    const operation = run(action === 'saveSelection'
      ? { action, revision: pending.revision, previous: '{}', selection: '{"tx":{"mode":"all","ids":[]}}' }
      : { action, revision: pending.revision, data: { qq: { updateTime: 0, isAutoUpdate: true } } })
    await blocked
    profile['sync.webdav.username'] = 'b'
    proceed()
    await assert.rejects(operation, /local_changed/)
    profile['sync.webdav.username'] = 'a'
    assert.deepEqual(await run({ action: 'pending' }), pending)
  })
}

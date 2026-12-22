const assert = require('node:assert/strict')
const { test } = require('node:test')
const loadTypescript = require('./helpers/load-typescript.cjs')

const example = {
  identity: 'account-and-target',
  items: { playlists: { local: 'local', remote: 'remote', remoteMissing: false } },
}

function fixture(t, persisted = null, { appSetting = {}, lock = 'available' } = {}) {
  const oldWindow = global.window
  global.window = { i18n: { t: key => key } }
  t.after(() => { global.window = oldWindow })
  const replies = []
  const calls = []
  const actions = []
  const load = loadTypescript({
    '@common/utils/vueTools': { reactive: value => value },
    '@renderer/utils/ipc': {
      getWebDAVLastResult: async() => persisted,
      runWebDAV: async(operation, resolution, skipDownloadRestore) => {
        calls.push(skipDownloadRestore ? [operation, resolution, skipDownloadRestore] : [operation, resolution])
        const result = replies.shift()
        if (result instanceof Error) throw result
        return { time: 123, operation, uploaded: [], downloaded: [], ...result }
      },
    },
    './setting': { appSetting },
    './download/action': { withDownloadListSync: async call => {
      actions.push('downloads')
      if (lock === 'blocked') throw new Error('downloads_running')
      const result = await call()
      if (lock === 'after-call') throw new Error('downloads_running')
      return result
    } },
    '@common/utils/errorMessage': { errorForTransport: error => error },
    './syncStatus': { beginSync: key => actions.push('begin:' + key), finishSync: key => actions.push('finish:' + key) },
  })
  return { ...load('src/renderer/store/webdav.ts'), replies, calls, actions }
}

test('testing a connection and a failed inspection do not clear pending conflicts or overwrite the last sync from inspection', async t => {
  const f = fixture(t, { success: true, operation: 'test', conflictSnapshot: example })
  await f.initWebDAVStatus()
  assert.deepEqual(f.webdav.pending, example)
  f.replies.push({ success: true }, new Error('network down'))
  await f.runWebDAVAction('test')
  assert.deepEqual(f.webdav.pending, example)
  const before = f.webdav.result
  const inspection = await f.runWebDAVAction('inspect')
  assert.equal(inspection.success, false)
  assert.deepEqual(f.webdav.pending, example)
  assert.equal(f.webdav.result, before)
  assert.deepEqual(f.actions, ['begin:webdav:test', 'finish:webdav:test'])
})

test('inspection returns exact fresh versions, resolution forwards only choices and keeps download rendering protected', async t => {
  const f = fixture(t)
  const expected = {
    ...example,
    items: { ...example.items, downloadTasks: { local: 'tasks-local', remote: 'tasks-remote', remoteMissing: false } },
  }
  f.replies.push({ success: true, conflictSnapshot: expected }, { success: false, error: 'conflict', conflictSnapshot: example, downloaded: ['downloadTasks'] })
  const preview = await f.runWebDAVAction('inspect')
  const selection = { downloadTasks: 'remote' }
  await f.runWebDAVAction('resolve', { expected: preview.conflictSnapshot, selection })
  assert.deepEqual(f.calls, [['inspect', undefined], ['resolve', { expected, selection }]])
  assert.deepEqual(f.actions, ['begin:webdav', 'downloads', 'finish:webdav'])
  assert.deepEqual(f.webdav.pending, example)
  assert.deepEqual(f.webdav.result.downloaded, ['downloadTasks'])
  f.replies.push({ success: true })
  await f.runWebDAVAction('sync')
  assert.equal(f.webdav.pending, null)
})

test('an active download skips only download restore for sync and conflict choices, never for forced download', async t => {
  const f = fixture(t, null, { appSetting: { 'sync.webdav.downloadTasks': true }, lock: 'blocked' })
  const selection = { downloadTasks: 'remote', settings: 'remote' }
  const resolution = { expected: example, selection }
  f.replies.push({ success: false, error: 'downloads_running', downloaded: ['settings'] }, { success: false, error: 'downloads_running', downloaded: ['settings'] })
  assert.deepEqual((await f.runWebDAVAction('sync')).downloaded, ['settings'])
  assert.deepEqual((await f.runWebDAVAction('resolve', resolution)).downloaded, ['settings'])
  assert.equal((await f.runWebDAVAction('download')).error, 'downloads_running')
  assert.deepEqual(f.calls, [['sync', undefined, true], ['resolve', resolution, true]])
})

test('download wrapper failure after dispatch never resends sync', async t => {
  const f = fixture(t, null, { appSetting: { 'sync.webdav.downloadTasks': true }, lock: 'after-call' })
  f.replies.push({ success: true, uploaded: ['settings'] })
  assert.equal((await f.runWebDAVAction('sync')).error, 'downloads_running')
  assert.deepEqual(f.calls, [['sync', undefined]])
})

test('playlist choices submit as one group while unrelated settings can submit first', async t => {
  const f = fixture(t)
  const first = 'c'.repeat(64)
  const second = 'd'.repeat(64)
  const expected = {
    ...example,
    items: {
      playlists: { ...example.items.playlists, target: 'target', base: 'base' },
      settings: { local: 'settings-local', remote: 'settings-remote', remoteMissing: false },
    },
  }
  const playlistConflicts = [
    { id: first, kind: 'name', title: 'Night Drive', local: 'Night Drive', remote: 'Morning Walk' },
    { id: second, kind: 'order', title: 'Favorites', local: 'B, A', remote: 'A, B' },
  ]
  f.replies.push({ success: true, conflictSnapshot: expected, playlistConflicts })
  const preview = await f.runWebDAVAction('inspect')
  assert.equal(f.buildWebDAVResolution(preview, {}, {}), undefined)
  assert.equal(f.buildWebDAVResolution(preview, { playlists: 'local' }, { [first]: 'remote' }), undefined)
  assert.deepEqual(f.buildWebDAVResolution(preview, { settings: 'remote' }, { [first]: 'remote' }), {
    expected, selection: { settings: 'remote' },
  })
  const ready = f.buildWebDAVResolution(preview, { settings: 'remote' }, { [first]: 'remote', [second]: 'local', stale: 'remote' })
  assert.deepEqual(ready, { expected, selection: { settings: 'remote' }, playlistChoices: { [first]: 'remote', [second]: 'local' } })
  f.replies.push({ success: true })
  await f.runWebDAVAction('resolve', ready)
  assert.deepEqual(f.calls.at(-1), ['resolve', ready])
  assert.equal(f.webdav.pending, null)
})

test('a previously unchosen reactive playlist row updates whether the whole group can submit', t => {
  const f = fixture(t)
  const { computed, reactive } = require('vue')
  const id = 'a'.repeat(64)
  const choices = reactive({})
  const preview = { conflictSnapshot: example, playlistConflicts: [{ id }] }
  const submission = computed(() => f.buildWebDAVResolution(preview, {}, choices))
  assert.equal(submission.value, undefined)
  choices[id] = 'local'
  assert.deepEqual(submission.value?.playlistChoices, { [id]: 'local' })
  delete choices[id]
  assert.equal(submission.value, undefined)
})

test('a whole playlist choice still works when the preview has no common snapshot', t => {
  const f = fixture(t)
  assert.deepEqual(f.buildWebDAVResolution({ conflictSnapshot: example }, { playlists: 'local' }, {}), {
    expected: example, selection: { playlists: 'local' },
  })
})

test('granular playlist choices are checked by the main IPC policy', () => {
  const policy = loadTypescript({ path: require('node:path'), os: require('node:os'), crypto: require('node:crypto'), 'electron-log/node': { hooks: [], error() {} } })('src/main/utils/ipcPolicy.ts')
  const url = 'file:///window/main.html'
  const sender = { mainFrame: { url }, once() {}, isDestroyed: () => false }
  const event = { sender, senderFrame: sender.mainFrame }
  policy.registerIpcWindow(sender, 'main', url)
  const digest = 'a'.repeat(64)
  const id = 'b'.repeat(64)
  const expected = {
    identity: digest,
    items: { playlists: { local: digest, remote: digest, target: digest, base: digest, remoteMissing: false } },
  }
  const send = resolution => policy.assertIpcRequest(event, 'winMain_webdav_action', { operation: 'resolve', resolution })
  assert.doesNotThrow(() => send({ expected, selection: {}, playlistChoices: { [id]: 'remote' } }))
  assert.doesNotThrow(() => send({ expected, selection: { playlists: 'local' } }))
  for (const resolution of [
    { expected, selection: {}, playlistChoices: {} },
    { expected, selection: {}, playlistChoices: { bad_id: 'remote' } },
    { expected, selection: {}, playlistChoices: { [id]: 'both' } },
    { expected, selection: { playlists: 'local' }, playlistChoices: { [id]: 'remote' } },
    { expected: { ...expected, items: {} }, selection: {}, playlistChoices: { [id]: 'local' } },
  ]) assert.throws(() => send(resolution), { code: 'IPC_ARGUMENT_INVALID' })
})

test('WebDAV dialog compiles with the fine-grained choices and independent application controls', () => {
  const fs = require('node:fs')
  const { parse, compileScript, compileTemplate } = require('@vue/compiler-sfc')
  const filename = 'src/renderer/views/Setting/components/SettingSync/SyncWebDAV.vue'
  const parsed = parse(fs.readFileSync(filename, 'utf8'), { filename })
  assert.deepEqual(parsed.errors, [])
  const script = compileScript(parsed.descriptor, { id: 'webdav-conflict-ui' })
  const template = compileTemplate({
    source: parsed.descriptor.template.content,
    filename,
    id: 'webdav-conflict-ui',
    compilerOptions: { bindingMetadata: script.bindings },
  })
  assert.deepEqual(template.errors, [])
  assert.match(template.code, /setting__sync_webdav_playlist_remaining/)
  assert.match(template.code, /setting__sync_webdav_conflict_apply_scope/)
})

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

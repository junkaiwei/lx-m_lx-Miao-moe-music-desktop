// Run with: node --test test/webdav-sync-flow.test.mjs
// Drives the real main-process runWebDAV/applyLocal code against an in-memory
// store, a fake WebDAV remote and fake source helpers. No Electron, network or
// real user data is involved. It verifies section capture, upload/download,
// isolation between ordinary and dedicated files, and local-change/failure handling.
import assert from 'node:assert/strict'
import { test, after } from 'node:test'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { compileFunction } from 'node:vm'
import ts from 'typescript'

const require = createRequire(import.meta.url)
const dirname = path.dirname(fileURLToPath(import.meta.url))
const srcRoot = path.resolve(dirname, '../src')
const cache = new Map()
function loadModule(full, mocks = {}) {
  if (cache.has(full)) return cache.get(full)
  const source = fs.readFileSync(full, 'utf8')
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  })
  const exports = {}
  cache.set(full, exports)
  const req = id => {
    if (Object.hasOwn(mocks, id)) return mocks[id]
    if (id.startsWith('node:')) return require(id)
    if (id.startsWith('@common/')) return loadModule(path.join(srcRoot, 'common', id.slice('@common/'.length) + '.ts'))
    if (id.startsWith('.')) {
      const base = path.resolve(path.dirname(full), id)
      if (fs.existsSync(base + '.ts')) return loadModule(base + '.ts', mocks)
      if (fs.existsSync(path.join(base, 'index.ts'))) return loadModule(path.join(base, 'index.ts'))
      return loadModule(base + '.ts')
    }
    return require(id)
  }
  compileFunction(outputText, ['exports', 'require', 'module', '__filename', '__dirname'], { filename: full })(exports, req, { exports }, full, path.dirname(full))
  return exports
}
const load = rel => loadModule(path.join(srcRoot, rel))
const clone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value))
const defaultSetting = load('common/defaultSetting.ts').default
const { resolveConfig } = load('main/modules/webdav/client.ts')

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lxm-webdav-flow-'))
after(() => fs.rmSync(tempRoot, { recursive: true, force: true }))

// ---------------------------------------------------------------------------
// A small stand-in for @main/utils/store with the same non-reentrant queue.
// ---------------------------------------------------------------------------
const stores = new Map()
let writes = Promise.resolve()
let recoveryError = null
const withStoreExclusive = action => {
  const task = writes.then(action)
  writes = task.catch(() => {})
  return task
}
const protectStoreRecovery = error => { recoveryError = error }
const flushStores = async() => {
  do {
    await Promise.resolve()
    const pending = writes
    await pending
    if (pending === writes && ![...stores.values()].some(store => store.pending)) return
  } while (true)
}
class MockStore {
  constructor(name) {
    this.filePath = path.join(tempRoot, name + '.json')
    this.value = {}
    this.changes = []
  }

  get pending() { return this.changes.length > 0 }

  update(change) {
    const first = !this.changes.length
    const task = new Promise((resolve, reject) => { this.changes.push({ change, resolve, reject }) })
    task.catch(() => {})
    if (first) {
      withStoreExclusive(async() => {
        const batch = this.changes.splice(0)
        try {
          if (recoveryError) throw recoveryError
          let next = clone(this.value)
          for (const item of batch) next = item.change(next)
          this.value = clone(next)
          for (const item of batch) item.resolve()
        } catch (error) { for (const item of batch) item.reject(error) }
      })
    }
    return task
  }

  snapshot() { return clone(this.value) }
  acceptCommitted(value) { this.value = clone(value) }
  get(key) { return clone(this.value[key]) }
  has(key) { return Object.hasOwn(this.value, key) }
  set(key, value) { const saved = clone(value); return this.update(data => ({ ...data, [key]: saved })) }
  override(value) { const saved = clone(value); return this.update(() => saved) }
}
const getStore = name => {
  if (!stores.has(name)) stores.set(name, new MockStore(name))
  return stores.get(name)
}
const storeModule = { __esModule: true, default: getStore, withStoreExclusive, protectStoreRecovery, flushStores }

// ---------------------------------------------------------------------------
// Mutable fake environment used by the mocked main imports.
// ---------------------------------------------------------------------------
const lxScript = "/*\n * @name Sync LX\n * @version 1.0\n */\nconsole.log('never evaluated')"
const lxRecord = (name = 'Sync LX', marker = 'one') => ({
  id: 'user_api_sync_' + marker,
  name,
  description: 'sync test',
  allowShowUpdateAlert: true,
  version: '1.0',
  sourceUrl: 'https://example.com/source.js?key=' + marker,
  script: lxScript + '\n// ' + marker,
})
const mfId = 'musicfree_' + 'a1b2c3d4'.repeat(3)
const mfRecord = (name = 'MF Sync', version = '1.0.0') => ({
  id: mfId,
  name,
  version,
  author: 'tester',
  methods: ['search'],
  primaryKey: ['musicId'],
  supportedSearchType: ['music'],
  userVariables: [{ key: 'token', title: 'Token' }],
  variables: { token: 'value-' + version },
  enabled: true,
  sourceUrl: 'http://example.com/mf.js?x=1',
  script: "module.exports = { platform: 'MF Sync', version: '" + version + "' }",
})

const env = {
  files: new Map(),
  reads: [],
  uploads: [],
  restores: [],
  revision: 'rev-1',
  configEvents: [],
  listEvents: 0,
  dislikeEvents: 0,
  failRestore: false,
  failProtectedWriteTimes: 0,
  protectedAttempts: [],
  lastProtected: null,
  onRead: null,
  userApis: [],
  mfRecords: [],
  cookieWrites: [],
  cookieVersions: { wy: 0, tx: 0, kg: 0 },
}
const worker = {
  webdavRead: async sections => ({
    data: {}, revision: env.revision,
    revisions: Object.fromEntries(sections.map(section => [section, env.revision])),
  }),
  webdavRevision: async() => env.revision,
  webdavRestore: async(root, data, files, sections, revision) => {
    env.restores.push({ data: clone(data), files: clone(files), sections: [...sections], revision })
    if (env.failRestore === 'rollback_failed') throw new Error('backup:rollback_failed')
    if (env.failRestore) throw Object.assign(new Error('simulated worker failure'), { code: 'E_WORKER_TEST' })
    if (revision !== env.revision) throw Object.assign(new Error('local_changed'), { code: 'local_changed' })
    return { hashes: {} }
  },
}
const writeProtectedConfig = async(filePath, value) => {
  env.protectedAttempts.push(clone(value.setting))
  if (env.failProtectedWriteTimes > 0) {
    env.failProtectedWriteTimes--
    throw Object.assign(new Error('simulated vault failure'), { code: 'CREDENTIAL_STORAGE_UNAVAILABLE' })
  }
  env.lastProtected = clone(value)
}
const serializePublicConfig = value => JSON.stringify({
  ...value,
  setting: Object.fromEntries(Object.entries(value.setting ?? {}).filter(([key]) => !key.startsWith('cookie.') && !['sync.webdav.url', 'sync.webdav.username', 'sync.webdav.password'].includes(key))),
})
// Same semantics for the primitive setting values used by WebDAV.
const mergeSetting = (origin, target) => {
  const setting = { ...origin }
  const updatedSettingKeys = []
  const updatedSetting = {}
  for (const [key, value] of Object.entries(target ?? {})) {
    if (value === undefined || setting[key] === value) continue
    updatedSettingKeys.push(key)
    updatedSetting[key] = value
    setting[key] = value
  }
  return { setting, updatedSettingKeys, updatedSetting }
}
const createClient = (config, fileName = 'lx-music-sync.json') => {
  const { identity, file, directory } = resolveConfig(config, fileName)
  return {
    identity, directory: directory.href,
    async read() {
      env.reads.push(file.pathname)
      if (env.onRead) { const run = env.onRead; env.onRead = null; await run(file.pathname) }
      const content = env.files.get(file.pathname) ?? null
      return { content, etag: content == null ? undefined : String(env.uploads.length + 1) }
    },
    async write(content, old, check) {
      if (check) await check()
      env.files.set(file.pathname, content)
      env.uploads.push({ path: file.pathname, content })
      return { content, etag: 'etag-' + env.uploads.length }
    },
    async test() {},
  }
}
const apiUtils = loadModule(path.join(srcRoot, 'main/modules/userApi/utils.ts'), {
  './config': { userApis: [] },
  '@main/utils/store': storeModule,
})
const webdav = loadModule(path.join(srcRoot, 'main/modules/webdav/index.ts'), {
  '@main/utils/store': storeModule,
  '@main/utils': { __esModule: true, mergeSetting },
  '@main/utils/credentials': { __esModule: true, serializePublicConfig, writeProtectedConfig },
  './client': { __esModule: true, createClient, resolveConfig },
  './cookieIdentity': { verifyCookieIdentity: async() => ({ status: 'valid', identity: { accountId: '7' } }) },
  '../userApi/utils': apiUtils,
  '../userApi/index': { applySyncedSources: async(before, next, isCurrent) => {
    await apiUtils.replaceSyncedApis(before, next, isCurrent)
  } },
})

const baseSetting = overrides => ({
  ...clone(defaultSetting),
  'sync.webdav.enable': true,
  'sync.webdav.url': 'https://dav.example.com/',
  'sync.webdav.username': 'tester',
  'sync.webdav.password': 'webdav-password',
  'sync.webdav.directory': 'lx-music',
  'sync.webdav.playlistsDirectory': 'LX_Music',
  'sync.webdav.playlists': false,
  'sync.webdav.downloadHistory': false,
  'sync.webdav.downloadTasks': false,
  'sync.webdav.settings': false,
  'sync.webdav.dislike': false,
  'sync.webdav.cookies': false,
  'sync.webdav.userApis': false,
  'sync.webdav.userApisWithMobile': false,
  'sync.webdav.cookiesWithMobile': false,
  'cookie.wy': '',
  'cookie.tx': '',
  'cookie.kg': '',
  'cookie.kw': '',
  'cookie.mg': '',
  'common.langId': 'zh-cn',
  ...overrides,
})
const reset = (overrides = {}, sourceState = {}) => {
  stores.clear()
  writes = Promise.resolve()
  recoveryError = null
  env.files = new Map()
  env.reads = []
  env.uploads = []
  env.restores = []
  env.revision = 'rev-1'
  env.configEvents = []
  env.listEvents = 0
  env.dislikeEvents = 0
  env.failRestore = false
  env.failProtectedWriteTimes = 0
  env.protectedAttempts = []
  env.lastProtected = null
  env.onRead = null
  env.userApis = clone(sourceState.userApis ?? [])
  env.mfRecords = clone(sourceState.mfRecords ?? [])
  env.cookieVersions = { wy: 0, tx: 0, kg: 0 }
  env.cookieWrites = []
  getStore('user_api').acceptCommitted({ userApis: env.userApis })
  getStore('musicfree').acceptCommitted({ plugins: env.mfRecords })
  const setting = baseSetting(overrides)
  getStore('config_v2').acceptCommitted({ version: setting.version, setting: clone(setting) })
  global.lxDataPath = tempRoot
  global.lx = {
    appSetting: setting,
    worker: { dbService: worker },
    event_app: {
      cookieCredential: platform => ({ version: env.cookieVersions[platform], cookie: global.lx.appSetting['cookie.' + platform], pending: false }),
      update_config: async(changes, guard, rotate) => {
        if (guard && !guard(global.lx.appSetting)) return false
        for (const [key, value] of Object.entries(changes)) {
          if (rotate || !guard) env.cookieVersions[key.slice(7)]++
          global.lx.appSetting[key] = value
        }
        const config = getStore('config_v2')
        await config.set('setting', { ...global.lx.appSetting })
        env.cookieWrites.push(changes)
        return true
      },
      qq_cookie_committed() {},
      config_committed: (nextSetting, keys, changed) => {
        env.configEvents.push({ setting: clone(nextSetting), keys: [...keys], changed: clone(changed) })
        global.lx.appSetting = nextSetting
      },
    },
    event_list: { list_data_restored: () => { env.listEvents++ } },
    event_dislike: { dislike_data_restored: () => { env.dislikeEvents++ } },
  }
}
const snapshot = data => JSON.stringify({ type: 'lx-music-webdav', version: 1, updatedAt: 1700000000000, data })
const run = operation => webdav.runWebDAV(operation)

const primary = '/lx-music/lx-music-sync.json'
const independentCookies = '/lx-music/lxm_cookies.json'
const independentSources = '/lx-music/lxm_user_apis.json'
const mobileCookies = '/LX_Music/cookies.json'
const mobileSources = '/LX_Music/user_apis.json'
const legacy = {
  cookies: { wy: 'remote-wy', tx: 'remote-tx', kg: 'remote-kg', kw: 'remote-kw', mg: 'remote-mg' },
  userApi: [lxRecord('Legacy LX', 'legacy')],
  musicfree: [mfRecord('Legacy MF')],
  downloadHistory: [{ id: 'old-complete' }],
  downloadTasks: [{ id: 'old-pending' }],
}
const ordinary = data => env.files.set(primary, snapshot(data))
const parse = path => JSON.parse(env.files.get(path))
const assertLegacyUntouched = () => {
  for (const [key, value] of Object.entries(legacy)) assert.deepEqual(parse(primary).data[key], value)
}
const assertNoRetiredGroupsRestored = () => {
  assert.equal(env.protectedAttempts.length, 0)
  assert.equal(env.cookieWrites.length, 0)
  assert.ok(env.restores.every(restore => Object.keys(restore.data).every(key => ['settings', 'dislike', 'playlists'].includes(key))))
}

test('settings upload preserves legacy ordinary Cookie, source, MusicFree and download fields without generating requests to their files', async() => {
  const lx = lxRecord()
  const mf = mfRecord()
  reset({ 'sync.webdav.settings': true, 'cookie.wy': 'local-wy', 'common.langId': 'en-us' }, { userApis: [lx], mfRecords: [mf] })
  ordinary({ ...legacy, settings: { 'common.langId': 'zh-cn' } })
  const result = await run('upload')
  assert.equal(result.success, true, JSON.stringify(result))
  assert.deepEqual(result.uploaded, ['settings'])
  assert.equal(parse(primary).data.settings['common.langId'], 'en-us')
  assertLegacyUntouched()
  assert.deepEqual(env.uploads.map(row => row.path), [primary])
  assert.deepEqual([...new Set(env.reads)], [primary])
  assert.deepEqual(getStore('user_api').get('userApis'), [lx])
  assert.deepEqual(getStore('musicfree').get('plugins'), [mf])
  assertNoRetiredGroupsRestored()
})

test('empty legacy account and source groups in ordinary snapshot do not clear local accounts or sources', async() => {
  const lx = lxRecord()
  const mf = mfRecord()
  reset({ 'sync.webdav.settings': true, 'cookie.wy': 'to-keep', 'cookie.mg': 'also-keep' }, { userApis: [lx], mfRecords: [mf] })
  ordinary({ settings: { 'common.langId': 'en-us' }, cookies: {}, userApi: [], musicfree: [], downloadHistory: [], downloadTasks: [] })
  const result = await run('download')
  assert.equal(result.success, true, JSON.stringify(result))
  assert.deepEqual(result.downloaded, ['settings'])
  assert.equal(global.lx.appSetting['cookie.wy'], 'to-keep')
  assert.equal(global.lx.appSetting['cookie.mg'], 'also-keep')
  assert.deepEqual(getStore('user_api').get('userApis'), [lx])
  assert.deepEqual(getStore('musicfree').get('plugins'), [mf])
  assertNoRetiredGroupsRestored()
})

test('dedicated LX and Cookie shared switches use desktop files by default and mobile files after switching, never upload MusicFree or old ordinary groups', async() => {
  const lx = lxRecord()
  const mf = mfRecord()
  reset({ 'sync.webdav.userApis': true, 'sync.webdav.cookies': true, 'cookie.wy': 'MUSIC_U=local-wy', 'cookie.kw': 'private-kw', 'cookie.mg': 'private-mg' }, { userApis: [lx], mfRecords: [mf] })
  ordinary({ ...legacy, settings: { 'common.langId': 'zh-cn' } })
  const result = await run('upload')
  assert.equal(result.success, true, JSON.stringify(result))
  assert.deepEqual(result.uploaded, ['userApis', 'cookies'])
  assert.deepEqual(env.uploads.map(row => row.path), [independentSources, independentCookies])
  assert.equal(parse(independentSources).data.scripts[lx.id], lx.script)
  assert.equal(parse(independentCookies).data.cookies['common.wy_cookie'], 'MUSIC_U=local-wy')
  assert.equal(JSON.stringify(parse(independentCookies)).includes('private-kw'), false)
  assert.equal(JSON.stringify(parse(independentCookies)).includes('private-mg'), false)
  assert.equal(env.uploads.some(row => row.content.includes(mf.script)), false)
  assertLegacyUntouched()
  global.lx.appSetting['sync.webdav.userApisWithMobile'] = true
  global.lx.appSetting['sync.webdav.cookiesWithMobile'] = true
  const mobile = await run('upload')
  assert.equal(mobile.success, true, JSON.stringify(mobile))
  assert.deepEqual(env.uploads.slice(-2).map(row => row.path), [mobileSources, mobileCookies])
  assert.equal(parse(mobileSources).data.scripts[lx.id], lx.script)
  assert.equal(parse(mobileCookies).data.cookies['common.wy_cookie'], 'MUSIC_U=local-wy')
  assert.equal(env.reads.includes(primary), false)
  assertLegacyUntouched()
  assertNoRetiredGroupsRestored()

  // A legitimate mobile change goes through the dedicated read/apply paths.
  const sourceUpdate = parse(mobileSources)
  const cloudId = sourceUpdate.data.list[0].id
  sourceUpdate.data.scripts[cloudId] += '\n// remote edit'
  env.files.set(mobileSources, JSON.stringify(sourceUpdate))
  const cookieUpdate = parse(mobileCookies)
  cookieUpdate.data.cookies['common.wy_cookie'] = 'MUSIC_U=remote-wy'
  env.files.set(mobileCookies, JSON.stringify(cookieUpdate))
  const downloaded = await run('download')
  assert.equal(downloaded.success, true, JSON.stringify(downloaded))
  assert.deepEqual(downloaded.downloaded, ['userApis', 'cookies'])
  const local = getStore('user_api').get('userApis')[0]
  assert.equal(local.id, lx.id)
  assert.equal(local.sourceUrl, lx.sourceUrl)
  assert.equal(await apiUtils.getScript(local.id), sourceUpdate.data.scripts[cloudId])
  assert.equal(global.lx.appSetting['cookie.wy'], 'MUSIC_U=remote-wy')
  assert.equal(global.lx.appSetting['cookie.kw'], 'private-kw')
  assert.equal(global.lx.appSetting['cookie.mg'], 'private-mg')
  assert.deepEqual(getStore('musicfree').get('plugins'), [mf])
  assert.deepEqual(env.cookieWrites, [{ 'cookie.wy': 'MUSIC_U=remote-wy' }])
  assert.equal(env.restores.length, 0)
  assert.equal(env.reads.includes(primary), false)
  assertLegacyUntouched()
})

test('ordinary worker failure does not roll back independent source upload or affect local accounts; retry does not repeat a completed upload', async() => {
  const lx = lxRecord(), mf = mfRecord()
  reset({ 'sync.webdav.settings': true, 'sync.webdav.userApis': true, 'cookie.wy': 'keep' }, { userApis: [lx], mfRecords: [mf] })
  // Establish matching settings and a source base first.
  let result = await run('upload')
  assert.equal(result.success, true, JSON.stringify(result))
  const settings = parse(primary)
  settings.data.settings['common.langId'] = 'en-us'
  settings.data = { ...legacy, ...settings.data }
  env.files.set(primary, JSON.stringify(settings))
  const newScript = lx.script + '\n// local edit'
  await getStore('user_api').set('userApis', [{ ...lx, script: newScript }])
  env.failRestore = true
  result = await run('sync')
  assert.equal(result.success, false)
  assert.equal(result.error, 'local_error')
  assert.equal(parse(independentSources).data.scripts[lx.id], newScript)
  assert.deepEqual(result.uploaded, ['userApis'])
  assert.equal(global.lx.appSetting['common.langId'], 'zh-cn')
  assert.deepEqual(getStore('musicfree').get('plugins'), [mf])
  assertNoRetiredGroupsRestored()
  env.failRestore = false
  const count = env.uploads.length
  result = await run('sync')
  assert.equal(result.success, true, JSON.stringify(result))
  assert.deepEqual(result.downloaded, ['settings'])
  assert.equal(env.uploads.length, count)
  assert.equal(global.lx.appSetting['common.langId'], 'en-us')
  assertLegacyUntouched()
})

test('ordinary download does not use the protected Cookie writer even when old Cookie/source sections exist', async() => {
  const lx = lxRecord(), mf = mfRecord()
  reset({ 'sync.webdav.settings': true, 'cookie.wy': 'local-wy' }, { userApis: [lx], mfRecords: [mf] })
  ordinary({ ...legacy, settings: { 'common.langId': 'en-us', 'cookie.wy': 'forged' } })
  env.failProtectedWriteTimes = 1
  const result = await run('download')
  assert.equal(result.success, true, JSON.stringify(result))
  assert.equal(global.lx.appSetting['cookie.wy'], 'local-wy')
  assert.equal(getStore('config_v2').get('setting')['cookie.wy'], 'local-wy')
  assert.deepEqual(getStore('user_api').get('userApis'), [lx])
  assert.deepEqual(getStore('musicfree').get('plugins'), [mf])
  assert.equal(env.configEvents.length, 1)
  assertNoRetiredGroupsRestored()
})

test('ordinary worker failure leaves settings, old accounts, sources and snapshot untouched', async() => {
  const lx = lxRecord(), mf = mfRecord()
  reset({ 'sync.webdav.settings': true, 'cookie.wy': 'local-wy' }, { userApis: [lx], mfRecords: [mf] })
  ordinary({ ...legacy, settings: { 'common.langId': 'en-us' } })
  env.failRestore = true
  const result = await run('download')
  assert.equal(result.success, false)
  assert.equal(result.error, 'local_error')
  assert.equal(global.lx.appSetting['common.langId'], 'zh-cn')
  assert.equal(global.lx.appSetting['cookie.wy'], 'local-wy')
  assert.equal(getStore('config_v2').get('setting')['common.langId'], 'zh-cn')
  assert.deepEqual(getStore('user_api').get('userApis'), [lx])
  assert.deepEqual(getStore('musicfree').get('plugins'), [mf])
  assert.equal(env.configEvents.length, 0)
  assertLegacyUntouched()
  assertNoRetiredGroupsRestored()
})

test('a concurrent source edit during unrelated settings transfer is preserved; the dedicated file is not contacted', async() => {
  const lx = lxRecord(), latest = lxRecord('newer', 'three')
  reset({ 'sync.webdav.settings': true }, { userApis: [lx] })
  ordinary({ ...legacy, settings: { 'common.langId': 'en-us' } })
  env.onRead = async() => { await getStore('user_api').set('userApis', [latest]) }
  const result = await run('download')
  assert.equal(result.success, true, JSON.stringify(result))
  assert.deepEqual(getStore('user_api').get('userApis'), [latest])
  assert.equal(global.lx.appSetting['common.langId'], 'en-us')
  assert.deepEqual([...new Set(env.reads)], [primary])
  assertNoRetiredGroupsRestored()
})

test('a concurrent Cookie change during unrelated settings transfer is retained in the latest local config', async() => {
  reset({ 'sync.webdav.settings': true, 'cookie.wy': 'local-wy' })
  ordinary({ ...legacy, settings: { 'common.langId': 'en-us' } })
  env.onRead = async() => {
    global.lx.appSetting['cookie.wy'] = 'edited-mid-sync'
    await getStore('config_v2').set('setting', global.lx.appSetting)
  }
  const result = await run('download')
  assert.equal(result.success, true, JSON.stringify(result))
  assert.equal(global.lx.appSetting['cookie.wy'], 'edited-mid-sync')
  assert.equal(getStore('config_v2').get('setting')['cookie.wy'], 'edited-mid-sync')
  assert.equal(global.lx.appSetting['common.langId'], 'en-us')
  assertNoRetiredGroupsRestored()
})

test('downloading a selected ordinary section that a legacy snapshot lacks reports missing_sections', async() => {
  reset({ 'sync.webdav.settings': true })
  ordinary({ ...legacy, dislike: 'a' })
  const result = await run('download')
  assert.equal(result.success, false)
  assert.equal(result.error, 'missing_sections')
  assert.deepEqual(result.sections, ['settings'])
  assert.equal(env.restores.length, 0)
  assertNoRetiredGroupsRestored()
})

test('a settings-only download still commits the public config through the worker, without credentials', async() => {
  reset({ 'sync.webdav.settings': true, 'cookie.wy': 'stay-local', 'common.langId': 'zh-cn' })
  ordinary({ settings: { 'common.langId': 'en-us' } })
  const result = await run('download')
  assert.equal(result.success, true, JSON.stringify(result))
  assert.deepEqual(result.downloaded, ['settings'])
  assert.equal(env.restores[0].files.length, 1)
  assert.equal(env.restores[0].files[0].name, 'config_v2.json')
  const publicConfig = JSON.parse(env.restores[0].files[0].data)
  assert.equal(publicConfig.setting['common.langId'], 'en-us')
  assert.equal('cookie.wy' in publicConfig.setting, false)
  assert.equal('sync.webdav.password' in publicConfig.setting, false)
  assert.equal(global.lx.appSetting['common.langId'], 'en-us')
  assert.equal(global.lx.appSetting['cookie.wy'], 'stay-local')
  assertNoRetiredGroupsRestored()
})

test('ordinary worker rollback_failed sets store recovery without touching old Cookie and source groups', async() => {
  const lx = lxRecord(), mf = mfRecord()
  reset({ 'sync.webdav.settings': true, 'cookie.wy': 'local-wy' }, { userApis: [lx], mfRecords: [mf] })
  ordinary({ ...legacy, settings: { 'common.langId': 'en-us' } })
  env.failRestore = 'rollback_failed'
  const result = await run('download')
  assert.equal(result.success, false)
  assert.equal(result.error, 'local_error')
  assert.match(String(result.diagnostic), /backup:rollback_failed/)
  assert.deepEqual(getStore('user_api').get('userApis'), [lx])
  assert.deepEqual(getStore('musicfree').get('plugins'), [mf])
  assert.ok(recoveryError)
  await assert.rejects(getStore('webdav').set('lastResult', { touched: true }))
  assertLegacyUntouched()
  assertNoRetiredGroupsRestored()
})

// Run with: node --test test/webdav-portable-sections.test.mjs
// Pure-node tests for the ordinary WebDAV snapshot's account/source sections.
// No Electron, network or real WebDAV server is used.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import path from 'node:path'
import { existsSync, readFileSync } from 'node:fs'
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
  const source = readFileSync(full, 'utf8')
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
      if (existsSync(base + '.ts')) return loadModule(base + '.ts', mocks)
      if (existsSync(path.join(base, 'index.ts'))) return loadModule(path.join(base, 'index.ts'), mocks)
      return loadModule(base + '.ts', mocks)
    }
    return require(id)
  }
  compileFunction(outputText, ['exports', 'require', 'module', '__filename', '__dirname'], { filename: full })(exports, req, { exports }, full, path.dirname(full))
  return exports
}
const load = rel => loadModule(path.join(srcRoot, rel))

const defaultSetting = load('common/defaultSetting.ts').default
const data = load('main/modules/webdav/data.ts')
const portable = load('common/portableData.ts')
const backup = load('common/backup.ts')
const plan = load('main/modules/webdav/plan.ts')
const client = load('main/modules/webdav/client.ts')
const userApiUtils = loadModule(path.join(srcRoot, 'main/modules/userApi/utils.ts'), {
  '@main/utils/store': { __esModule: true, default: () => { throw new Error('store is not available in pure tests') } },
})
const mfSync = load('main/modules/musicFree/sync.ts')
const { normalizeCookies, normalizeUserApis, normalizeMusicFreeRecords, PortableDataError } = portable
const { validateData, normalizeData, hash, SECTIONS, selectedSections, portableSettings, parseSnapshot } = data
const { validateBackupData, backupSectionCounts, mergeBackupSettings } = backup

const invalidBackupSection = section => error => error?.code === 'invalid' && (error.message.includes('backup:invalid:' + section) || error.message === 'backup:invalid:key')

const lxScript = "/*\n * @name Test Source\n * @version 1.0.0\n */\nconsole.log('never run while syncing')"
const lxRecord = () => ({
  id: 'user_api_test_1',
  name: 'Test Source',
  description: 'A source used only by tests',
  allowShowUpdateAlert: true,
  author: 'tester',
  homepage: 'https://example.com/source',
  version: '1.0.0',
  sourceUrl: 'https://example.com/source.js?key=abc',
  script: lxScript,
})
const mfId = 'musicfree_' + 'a1b2c3d4'.repeat(3)
const mfScript = "module.exports = { platform: 'Test', version: '1.0.0', async search () { return [] } }"
const mfRecord = () => ({
  id: mfId,
  name: 'MusicFree Test',
  version: '1.0.0',
  author: 'tester',
  methods: ['search', 'getMediaSource'],
  primaryKey: ['musicId'],
  supportedSearchType: ['music'],
  userVariables: [{ key: 'token', title: 'Token' }],
  variables: { token: 'secret value' },
  enabled: true,
  sourceUrl: 'http://example.com/plugin.js?raw=1',
  script: mfScript,
})

test('ordinary sync selects only playlists, settings and dislikes; shared items use dedicated files', () => {
  assert.deepEqual(SECTIONS, ['playlists', 'settings', 'dislike'])
  for (const key of ['cookies', 'userApis', 'cookiesWithMobile', 'userApisWithMobile']) assert.equal(defaultSetting[`sync.webdav.${key}`], false)
  assert.deepEqual(selectedSections(defaultSetting), ['playlists'])
  assert.deepEqual(selectedSections({ ...defaultSetting, 'sync.webdav.cookies': true, 'sync.webdav.userApis': true, 'sync.webdav.userApi': true, 'sync.webdav.musicfree': true, 'sync.webdav.downloadHistory': true, 'sync.webdav.downloadTasks': true, 'sync.webdav.playlists': false }), [])
  assert.deepEqual(selectedSections({ ...defaultSetting, 'sync.webdav.settings': true, 'sync.webdav.dislike': true }), SECTIONS)
})

test('cookies accept all five platforms, empty values and partial old sections', () => {
  const full = normalizeCookies({ mg: 'migu', kw: 'kuwo', kg: 'kugou', tx: 'qq', wy: 'netease' })
  assert.deepEqual(Object.keys(full), ['wy', 'tx', 'kg', 'kw', 'mg'])
  assert.deepEqual(full, { wy: 'netease', tx: 'qq', kg: 'kugou', kw: 'kuwo', mg: 'migu' })
  const empty = normalizeCookies({ wy: '', tx: '', kg: '', kw: '', mg: '' })
  assert.deepEqual(empty, { wy: '', tx: '', kg: '', kw: '', mg: '' })
  assert.deepEqual(normalizeCookies({ wy: 'only-one' }), { wy: 'only-one', tx: '', kg: '', kw: '', mg: '' })
  assert.deepEqual(normalizeCookies({}), { wy: '', tx: '', kg: '', kw: '', mg: '' })
  // Five-platform credential records belong to the local backup only.
  assert.deepEqual(validateBackupData({ cookies: full }).cookies, full)
  assert.deepEqual(validateBackupData({ cookies: empty }).cookies, empty)
  assert.equal(backupSectionCounts({ cookies: empty }).cookies, 0)
  assert.equal(backupSectionCounts({ cookies: full }).cookies, 5)
})

test('cookies reject bad shapes, platforms, lengths and control characters', () => {
  for (const bad of [null, [], 'cookie', 1]) assert.throws(() => normalizeCookies(bad), PortableDataError)
  for (const bad of [
    { wy: 1 }, { wy: null }, { wy: 'a\nb' }, { wy: 'a\rb' }, { wy: 'a\0b' }, { wy: 'x'.repeat(8193) },
    { unknown: 'x' }, { wy: 'ok', constructor: 'x' }, JSON.parse('{"__proto__":{"polluted":true},"wy":"x"}'),
  ]) {
    assert.throws(() => normalizeCookies(bad), PortableDataError)
    assert.throws(() => validateBackupData({ cookies: bad }), invalidBackupSection('cookies'))
  }
  assert.equal(({}).polluted, undefined)
  // Boundary is inclusive.
  assert.equal(normalizeCookies({ wy: 'x'.repeat(8192) }).wy.length, 8192)
})

test('LX source records roundtrip without executing scripts', () => {
  const input = lxRecord()
  const normalized = normalizeUserApis([input])
  assert.deepEqual(normalized, [input])
  const normalizedData = validateBackupData({ userApi: [input] })
  assert.deepEqual(normalizedData, { userApi: [input] })
  assert.deepEqual(validateBackupData(normalizedData), normalizedData)
  assert.equal(backupSectionCounts({ userApi: [] }).userApi, 0)
  assert.equal(backupSectionCounts(normalizedData).userApi, 1)
  // Optional fields can be absent and default the same way as the source helper.
  const minimal = { id: 'user_api_min', name: 'Min', script: '/* min */\n1', allowShowUpdateAlert: false }
  assert.deepEqual(normalizeUserApis([minimal]), [{ id: 'user_api_min', name: 'Min', description: '', allowShowUpdateAlert: false, script: '/* min */\n1' }])
  // Unknown, non-reserved fields are dropped rather than persisted.
  assert.deepEqual(normalizeUserApis([{ ...input, sources: { wy: {} }, junk: true }]), [input])
  // Both the legacy public http(s) URL rule and query strings are accepted.
  assert.equal(normalizeUserApis([{ ...input, sourceUrl: 'http://example.com/a.js?key=1' }])[0].sourceUrl, 'http://example.com/a.js?key=1')
  // At the 2 MiB script boundary the record is still valid.
  const big = { ...input, script: '/*' + 'x'.repeat(2 * 1024 * 1024 - 4) + '*/' }
  assert.equal(Buffer.byteLength(normalizeUserApis([big])[0].script), 2 * 1024 * 1024)
})

test('LX source records reject invalid ids, scripts, metadata, URLs and prototype keys', () => {
  const good = lxRecord()
  const cases = [
    [{ ...good, id: 'bad' }],
    [{ ...good, id: 'user_api_' }],
    [{ ...good, id: 'user_api_bad id' }],
    [{ ...good, name: '' }],
    [{ ...good, name: 1 }],
    [{ ...good, description: 1 }],
    [{ ...good, allowShowUpdateAlert: 'yes' }],
    [{ ...good, author: {} }],
    [{ ...good, homepage: 'x'.repeat(2049) }],
    [{ ...good, version: 'x'.repeat(65) }],
    [{ ...good, script: '' }],
    [{ ...good, script: 'no metadata comment' }],
    [{ ...good, script: '/*' + 'x'.repeat(2 * 1024 * 1024) + '*/' }],
    [{ ...good, script: '/* ok */\0' }],
    [{ ...good, sourceUrl: 'javascript:alert(1)' }],
    [{ ...good, sourceUrl: 'https://user:pass@example.com/a.js' }],
    [{ ...good, sourceUrl: 'https://localhost/a.js' }],
    [{ ...good, sourceUrl: 'https://127.0.0.1/a.js' }],
    [good, { ...good }],
  ]
  for (const bad of cases) {
    assert.throws(() => normalizeUserApis(bad), PortableDataError)
    if (bad.length === 1) assert.throws(() => validateBackupData({ userApi: bad }), invalidBackupSection('userApi'))
  }
  const hostile = JSON.parse('{"__proto__":{"polluted":true},"id":"user_api_x","name":"x","script":"/* x */"}')
  assert.throws(() => normalizeUserApis([hostile]), PortableDataError)
  assert.equal(({}).polluted, undefined)
  assert.throws(() => validateBackupData({ userApi: 'nope' }), invalidBackupSection('userApi'))
  assert.equal(normalizeUserApis(Array.from({ length: 51 }, (_, index) => ({ ...good, id: `user_api_${index}` }))).length, 51)
})

test('MusicFree records roundtrip with plaintext variables but no script execution', () => {
  const input = mfRecord()
  const normalized = normalizeMusicFreeRecords([input])
  assert.deepEqual(normalized, [input])
  const data1 = { musicfree: [input] }
  assert.deepEqual(validateBackupData(data1), data1)
  assert.deepEqual(validateBackupData(validateBackupData(data1)), data1)
  assert.equal(backupSectionCounts({ musicfree: [] }).musicfree, 0)
  assert.equal(backupSectionCounts(data1).musicfree, 1)
  // Unknown metadata (error, future fields) is not persisted.
  assert.deepEqual(normalizeMusicFreeRecords([{ ...input, error: 'old error', extra: 1 }]), [input])
  // HTTPS and HTTPS with query are both accepted and normalised by URL.
  assert.equal(normalizeMusicFreeRecords([{ ...input, sourceUrl: 'https://example.com/p.js?x=1' }])[0].sourceUrl, 'https://example.com/p.js?x=1')
  // Variables may be empty strings, and sourceUrl may be absent.
  const minimal = { ...input, variables: { token: '' } }
  delete minimal.sourceUrl
  assert.deepEqual(normalizeMusicFreeRecords([minimal]), [minimal])
  const big = { ...input, script: 'x'.repeat(2 * 1024 * 1024) }
  assert.equal(Buffer.byteLength(normalizeMusicFreeRecords([big])[0].script), 2 * 1024 * 1024)
})

test('MusicFree records reject invalid ids, scripts, methods, variables, URLs and prototype keys', () => {
  const good = mfRecord()
  const cases = [
    [{ ...good, id: 'musicfree_xyz' }],
    [{ ...good, id: 'musicfree_' + 'A'.repeat(24) }],
    [{ ...good, id: 'musicfree_' + 'a'.repeat(23) }],
    [{ ...good, name: '' }],
    [{ ...good, name: 'x'.repeat(101) }],
    [{ ...good, version: 1 }],
    [{ ...good, methods: [] }],
    [{ ...good, methods: ['unknown'] }],
    [{ ...good, methods: ['search', 'search'] }],
    [{ ...good, primaryKey: [] }],
    [{ ...good, primaryKey: ['__proto__'] }],
    [{ ...good, supportedSearchType: ['x'.repeat(65)] }],
    [{ ...good, userVariables: [{ key: '__proto__', title: 'x' }] }],
    [{ ...good, userVariables: [{ key: 'a', title: 'x' }, { key: 'a', title: 'y' }] }],
    [{ ...good, variables: { token: 1 } }],
    [{ ...good, variables: { token: 'x'.repeat(8193) } }],
    [{ ...good, variables: { other: 'x' } }],
    [{ ...good, variables: JSON.parse('{"__proto__":"x"}') }],
    [{ ...good, enabled: 'true' }],
    [{ ...good, script: '' }],
    [{ ...good, script: 'x'.repeat(2 * 1024 * 1024 + 1) }],
    [{ ...good, script: 'x\0y' }],
    [{ ...good, sourceUrl: 'javascript:alert(1)' }],
    [{ ...good, sourceUrl: 'https://user:pass@example.com/p.js' }],
    [{ ...good, sourceUrl: 'https://localhost/p.js' }],
    [good, { ...good }],
  ]
  for (const bad of cases) {
    assert.throws(() => normalizeMusicFreeRecords(bad), PortableDataError)
    if (bad.length === 1) assert.throws(() => validateBackupData({ musicfree: bad }), invalidBackupSection('musicfree'))
  }
  const hostile = JSON.parse('{"__proto__":{"polluted":true},"id":"' + mfId + '","name":"x","version":"1","author":"a","methods":["search"],"primaryKey":["id"],"supportedSearchType":[],"userVariables":[],"variables":{},"enabled":true,"script":"1"}')
  assert.throws(() => normalizeMusicFreeRecords([hostile]), PortableDataError)
  assert.equal(({}).polluted, undefined)
  assert.throws(() => validateBackupData({ musicfree: {} }), invalidBackupSection('musicfree'))
  assert.throws(() => normalizeMusicFreeRecords(new Array(41).fill(null).map((_, index) => ({ ...good, id: 'musicfree_' + index.toString(16).padStart(24, '0') }))), PortableDataError)
})

test('hash and normalisation are stable across key order and whitespace of optional fields', () => {
  const reordered = Object.fromEntries(Object.entries(lxRecord()).reverse())
  assert.equal(hash(normalizeUserApis([reordered])), hash(normalizeUserApis([lxRecord()])))
  assert.equal(hash(normalizeMusicFreeRecords([Object.fromEntries(Object.entries(mfRecord()).reverse())])), hash(normalizeMusicFreeRecords([mfRecord()])))
  const cookieA = { wy: 'a', tx: 'b', kg: '', kw: '', mg: '' }
  const cookieB = { mg: '', kw: '', kg: '', tx: 'b', wy: 'a' }
  assert.equal(hash(normalizeCookies(cookieA)), hash(normalizeCookies(cookieB)))
  assert.notEqual(hash(normalizeCookies(cookieA)), hash(normalizeCookies({ ...cookieA, wy: 'changed' })))
  assert.equal(hash(validateBackupData({ cookies: cookieA })), hash(validateBackupData({ cookies: cookieB })))
})

test('old snapshots without account/source sections still parse, validate and normalise', () => {
  const old = {
    type: 'lx-music-webdav',
    version: 1,
    updatedAt: 1700000000000,
    data: {
      playlists: { defaultList: [], loveList: [], userList: [] },
      settings: { 'common.langId': 'zh-cn', 'list.loadingMode': 'progressive' },
      dislike: '',
    },
  }
  const parsed = parseSnapshot(JSON.stringify(old))
  assert.deepEqual(parsed, old)
  validateData(parsed.data, SECTIONS)
  const normalized = normalizeData(parsed.data, SECTIONS)
  assert.deepEqual(normalized, old.data)
  assert.equal('cookies' in normalized, false)
  assert.equal('userApi' in normalized, false)
  assert.equal('musicfree' in normalized, false)
  // The planner reports missing selected ordinary sections only, not retired groups.
  assert.deepEqual(plan.planSync('download', {}, { settings: parsed.data.settings }, {}, ['dislike']).missing, ['dislike'])
  assert.deepEqual(plan.planSync('sync', { dislike: '' }, {}, {}, ['dislike']).upload, ['dislike'])
  // Existing section validation still accepts a snapshot that has no new fields.
  assert.throws(() => parseSnapshot('{"type":"lx-music-webdav","version":2,"updatedAt":1,"data":{}}'), error => error?.code == 'invalid_data')
})

test('portable settings never carry cookies or the new switch keys', () => {
  const settings = {
    ...defaultSetting,
    'cookie.wy': 'secret-wy',
    'cookie.tx': 'secret-tx',
    'cookie.kg': 'secret-kg',
    'cookie.kw': 'secret-kw',
    'cookie.mg': 'secret-mg',
    'sync.webdav.cookies': true,
    'sync.webdav.userApis': true,
    'sync.webdav.userApisWithMobile': true,
    'common.apiSource.tx': 'user_api_local',
    'download.loadBalance': true,
    'download.loadBalanceSources': ['tx:user_api_local'],
    'common.langId': 'en-us',
  }
  const portable = portableSettings(settings)
  for (const key of Object.keys(portable)) {
    assert.equal(key.startsWith('cookie.'), false)
    assert.equal(key.startsWith('sync.'), false)
    assert.equal(key.startsWith('plugin.'), false)
    assert.equal(key.startsWith('common.apiSource'), false)
    assert.equal(key.startsWith('download.loadBalance'), false)
  }
  assert.equal(portable['common.langId'], 'en-us')
  // A settings section cannot smuggle cookies into the ordinary settings area.
  const normalized = normalizeData({ settings }, ['settings'])
  assert.equal(Object.keys(normalized.settings).some(key => key.startsWith('cookie.')), false)
  validateData({ settings }, ['settings'])
  // New sync switches are valid settings but explicitly excluded from sync.
  assert.equal(portableSettings({ 'sync.webdav.cookies': true })['sync.webdav.cookies'], undefined)
})

test('explicit local backup cookies override its settings, but ordinary sync excludes them', () => {
  const cookies = normalizeCookies({ wy: 'fresh-wy', tx: '', kg: '', kw: '', mg: '' })
  const merged = mergeBackupSettings({ 'common.langId': 'en-us', 'cookie.wy': 'stale', 'cookie.tx': 'stale-tx' }, cookies)
  assert.equal(merged['common.langId'], 'en-us')
  assert.equal(merged['cookie.wy'], 'fresh-wy')
  assert.equal(merged['cookie.tx'], '')
  assert.equal(mergeBackupSettings(undefined, cookies)['cookie.wy'], 'fresh-wy')
  assert.deepEqual(mergeBackupSettings({ 'common.langId': 'zh-cn' }, undefined), { 'common.langId': 'zh-cn' })
  assert.equal(mergeBackupSettings(undefined, undefined), undefined)
  assert.deepEqual(normalizeData({ settings: merged }, ['settings']), { settings: { 'common.langId': 'en-us' } })
})

test('the client accepts only ordinary and dedicated mobile/desktop file names', () => {
  const config = { url: 'https://dav.example.com/dav/', username: 'u', password: 'p', directory: 'lx-music' }
  assert.equal(client.resolveConfig(config).file.pathname, '/dav/lx-music/lx-music-sync.json')
  for (const name of ['playlists.json', 'user_apis.json', 'cookies.json', 'lxm_playlists.json', 'lxm_user_apis.json', 'lxm_cookies.json']) {
    assert.equal(client.resolveConfig(config, name).file.pathname, '/dav/lx-music/' + name)
  }
  // File names of the removed manual encrypted transfer are ordinary-looking
  // names now and must be rejected like any other unknown remote file.
  const formerPrivate = ['wy', 'lx', 'musicfree'].map(subject => ['lx', 'private', `${subject}.json`].join('-'))
  for (const name of [...formerPrivate, 'lists.json', 'other.json', '../' + formerPrivate[0]]) {
    assert.throws(() => client.resolveConfig(config, name), error => error?.code == 'invalid_config')
  }
})

test('mixed legacy ordinary snapshot keeps its raw fields but only supported sections normalise for restore', () => {
  const all = {
    cookies: normalizeCookies({ wy: 'w', tx: 't', kg: 'k', kw: 'q', mg: 'm' }),
    userApi: [lxRecord()],
    musicfree: [mfRecord()],
    downloadHistory: [{ id: 'old-history' }],
    downloadTasks: [{ id: 'old-task' }],
    settings: { 'common.langId': 'zh-cn' },
    dislike: '@foo#bar',
  }
  const raw = { type: 'lx-music-webdav', version: 1, updatedAt: 1, data: all }
  const parsed = parseSnapshot(JSON.stringify(raw))
  assert.deepEqual(parsed.data, all) // Retain raw fields for an upload to the same cloud file.
  const normalized = normalizeData(parsed.data, SECTIONS)
  assert.deepEqual(normalized, { settings: all.settings, dislike: all.dislike })
  validateData(parsed.data, SECTIONS)
  assert.equal(hash(normalizeData(normalized, SECTIONS)), hash(normalized))
  for (const key of ['settings', 'dislike']) validateData({ [key]: normalized[key] }, [key])
  // A separate full local backup still accepts real credential and source sections.
  const local = { cookies: all.cookies, userApi: all.userApi, musicfree: all.musicfree, settings: all.settings }
  assert.deepEqual(validateBackupData(local), local)
})

test('Local backup validators and the source helpers accept each other\'s canonical records', () => {
  // LX: our normalised output is accepted unchanged by the userApi helper and vice versa.
  const lx = normalizeUserApis([lxRecord()])
  assert.deepEqual(userApiUtils.validateUserApisForSync(lx), lx)
  assert.deepEqual(normalizeUserApis(userApiUtils.validateUserApisForSync([lxRecord()])), lx)
  // MusicFree: same shape and value normalisation on both sides (http sourceUrl included).
  const mf = normalizeMusicFreeRecords([mfRecord()])
  assert.deepEqual(mfSync.normalizeMusicFreeRecords(mf), mf)
  assert.deepEqual(normalizeMusicFreeRecords(mfSync.normalizeMusicFreeRecords([mfRecord()])), mf)
})

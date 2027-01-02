const assert = require('node:assert/strict')
const { test } = require('node:test')
const loader = require('./helpers/load-typescript.cjs')
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b }); return { promise, resolve, reject } }
const flush = () => new Promise(resolve => setImmediate(resolve))
const song = (id = 'kw_1') => ({ id, source: 'kw', name: 'song', singer: 'artist', interval: '03:00', meta: { albumName: 'album', _qualitys: { '128k': {}, '320k': {} } } })
function fixture(respond, findMusic = async() => [], getStoredUrl = async() => '') {
  const calls = [], apiSource = { value: 'user_api_first' }
  const qualityList = { value: {} }
  const appSetting = { 'player.playQuality': '128k', 'common.apiSource': 'user_api_first' }
  const providerStatus = new Map(), loadBalanceProviderStatus = new Map()
  const cachedReads = [], saves = []
  const makeProvider = (id, source, run) => ({
    status: true,
    apiInfo: {
      id, name: id, sources: { [source]: { type: 'music', actions: ['musicUrl'], qualitys: ['128k'] } },
      fakeApis: {
        [source]: { getMusicUrl: (song, quality) => {
          calls.push({ song, quality, source, provider: id })
          return { promise: run() }
        } },
      },
    },
  })
  global.window = { lx: { apiInitPromise: [Promise.resolve(true)] }, i18n: { t: key => key } }
  const load = loader({
    '@renderer/store': { apiSource, qualityList },
    '@renderer/core/apiSource': { providerStatus, loadBalanceProviderStatus },
    '@renderer/core/userApiApis': { createUserApiSourceApis: api => ({ apis: api.fakeApis }) },
    '@renderer/components/common/downloadQuality': loader()('src/renderer/components/common/downloadQuality.js'),
    '@renderer/store/list/action': { updateListMusics() {} },
    '@renderer/store/list/state': { allMusicList: new Map() },
    '@renderer/store/player/state': { playMusicInfo: {} },
    '@renderer/utils/musicSdk/wy/musicDetail': {},
    './qualityProbe': { recordDetailedQuality() {} },
    '@renderer/store/utils': { assertApiSupport: () => true },
    '@renderer/utils/musicSdk': { findMusic, ...Object.fromEntries(['kw', 'kg', 'tx'].map(source => [source, { getMusicUrl: (song, quality) => { calls.push({ song, quality, source }); return { promise: respond(calls.length, quality, source) } } }])) },
    '@renderer/utils/musicCover': { getMusicCoverUrl: async() => '' },
    '@renderer/utils/music': { getLocalFilePath: async(item) => item.meta.filePath },
    '@common/utils/common': { encodePath: value => value },
    '@renderer/utils/ipc': { getMusicUrl: async(song, quality) => { cachedReads.push({ song, quality }); return getStoredUrl(song, quality) }, saveMusicUrl: (...args) => saves.push(args) },
    '@renderer/store/setting': { appSetting },
    '@renderer/utils': { toOldMusicInfo: item => item, toNewMusicInfo: item => item },
    '@renderer/utils/message': { requestMsg: { tooManyRequests: 'rate limit' } },
    '@renderer/utils/musicSdk/api-source': {},
  })
  const utils = load('src/renderer/core/music/utils.ts')
  const online = load('src/renderer/core/music/online.ts')
  const local = load('src/renderer/core/music/local.ts')
  const get = (options = {}) => utils.handleGetOnlineMusicUrl({ musicInfo: song(), isRefresh: false, allowToggleSource: false, onToggleSource() {}, ...options })
  return { get, calls, apiSource, qualityList, utils, online, local, appSetting, providerStatus, loadBalanceProviderStatus, makeProvider, cachedReads, saves }
}

test('an explicit Master download tries Master for a FLAC-only playlist entry', async() => {
  const f = fixture(async(_count, quality) => ({ url: 'https://audio.test/master', type: quality }))
  f.qualityList.value.kw = ['128k', '320k', 'flac', 'master']
  const info = { ...song(), meta: { albumName: 'album', _qualitys: { flac: {} } } }
  assert.deepEqual(f.utils.getTryQualityList('master', info), ['master', 'flac', '320k', '128k'], 'upstream honors source declarations even with sparse song metadata')
  await f.get({ musicInfo: info, quality: 'master' })
  assert.equal(f.calls[0].quality, 'master')
})

test('an exact search match lets a playlist Atmos Plus request reach the source', async() => {
  const f = fixture(async(_count, quality) => ({ url: 'https://audio.test/atmos-plus', type: quality }))
  f.qualityList.value.kw = ['128k', '320k', 'flac', 'flac24bit', 'atmos', 'atmos_plus', 'master']
  const info = { ...song(), meta: { albumName: 'album', _qualitys: { flac: {}, flac24bit: {} } } }
  assert.deepEqual(f.utils.getTryQualityList('atmos_plus', info), ['atmos_plus', 'atmos', 'flac24bit', 'flac', '320k', '128k'])
  await f.get({ musicInfo: info, quality: 'atmos_plus' })
  assert.equal(f.calls[0].quality, 'atmos_plus')
})

test('B16: a fast match with an unavailable URL falls through to an untried platform', async() => {
  const searched = []
  const f = fixture(async(count, quality, source) => {
    if (source !== 'tx') throw new Error('unavailable')
    return { url: 'https://audio.test/recovered', type: quality }
  }, async(query, options) => {
    searched.push([...options.excludeSources])
    const source = options.excludeSources.includes('kg') ? 'tx' : 'kg'
    return [{ ...song(source + '_match'), source }]
  })
  const result = await f.get({ allowToggleSource: true, isRefresh: true })
  assert.equal(result.url, 'https://audio.test/recovered')
  assert.deepEqual(f.calls.map(call => call.source), ['kw', 'kg', 'tx'])
  assert.deepEqual(searched, [[], ['kw', 'kg']])
})

test('B17: source matches use stable identities, isolate metadata and refresh past pending work', async() => {
  const gates = [], inputs = []
  const f = fixture(() => {}, (query, options) => { inputs.push({ query, options }); const gate = deferred(); gates.push(gate); return gate.promise })
  const first = f.utils.getOtherSource(song())
  const duplicate = f.utils.getOtherSource(song())
  await flush()
  assert.equal(gates.length, 1)
  const refreshed = f.utils.getOtherSource(song(), true)
  await flush()
  assert.equal(gates.length, 2)
  assert.equal(inputs[1].options.refresh, true)
  gates[1].resolve([{ ...song('new'), source: 'kg' }])
  assert.equal((await refreshed)[0].id, 'new')
  gates[0].resolve([{ ...song('old'), source: 'kg' }])
  await Promise.all([first, duplicate])
  assert.equal((await f.utils.getOtherSource(song()))[0].id, 'new', 'a late older lookup must not overwrite refresh')
  const edited = f.utils.getOtherSource({ ...song(), name: 'edited title' })
  await flush()
  assert.equal(gates.length, 3)
  gates[2].resolve([])
  await edited
})
test('B02: concurrent cache misses share one upstream URL request', async() => {
  const gate = deferred(), f = fixture(() => gate.promise)
  const pending = Array.from({ length: 8 }, () => f.get({ musicInfo: song() }))
  await flush()
  assert.equal(f.calls.length, 1)
  gate.resolve({ url: 'https://audio.test/a', type: '128k' })
  assert((await Promise.all(pending)).every(result => result.url === 'https://audio.test/a'))
})
test('B02: refresh, song, quality and active API are isolated; rejection permits retry', async() => {
  const gates = Array.from({ length: 6 }, deferred), f = fixture(count => gates[count - 1].promise)
  const pending = [f.get(), f.get({ isRefresh: true }), f.get({ musicInfo: song('kw_2') }), f.get({ quality: '320k' })]
  await flush()
  f.apiSource.value = 'user_api_second'
  f.appSetting['common.apiSource.kw'] = 'user_api_second'
  pending.push(f.get())
  await flush()
  assert.equal(f.calls.length, 5)
  const settled = Promise.allSettled(pending)
  gates.slice(0, 5).forEach((gate, i) => i === 0 ? gate.reject(new Error('temporary failure')) : gate.resolve({ url: 'url', type: '128k' }))
  assert.equal((await settled)[0].status, 'rejected')
  f.apiSource.value = 'user_api_first'
  f.appSetting['common.apiSource.kw'] = ''
  const retry = f.get()
  await flush()
  assert.equal(f.calls.length, 6)
  gates[5].resolve({ url: 'recovered', type: '128k' })
  assert.equal((await retry).url, 'recovered')
})


test('disabled QQ neither checks cached URLs nor uses another playback provider or the download pool', async() => {
  const f = fixture(async() => { throw new Error('unexpected main source') }, undefined, async() => 'https://audio.test/old-qq')
  const info = { ...song('tx_1'), source: 'tx' }
  f.appSetting['common.apiSource.tx'] = 'temp'
  f.appSetting['common.apiSource.wy'] = 'user_api_playback'
  f.providerStatus.set('user_api_playback', f.makeProvider('user_api_playback', 'tx', async() => ({ url: 'playback', type: '128k' })))
  f.loadBalanceProviderStatus.set('user_api_download', f.makeProvider('user_api_download', 'tx', async() => ({ url: 'download', type: '128k' })))
  await assert.rejects(() => f.online.getMusicUrl({ musicInfo: info, isRefresh: false, allowToggleSource: false }), /No custom source configured/)
  assert.deepEqual(f.calls, [])
  assert.deepEqual(f.cachedReads, [])
  assert.deepEqual(f.saves, [])
})

test('main playback failure uses only currently selected playback providers, never the download-only pool', async() => {
  const f = fixture(async() => { throw new Error('primary unavailable') })
  const info = { ...song('tx_1'), source: 'tx' }
  const download = f.makeProvider('user_api_download', 'tx', async() => ({ url: 'download', type: '128k' }))
  f.loadBalanceProviderStatus.set('user_api_download', download)
  f.providerStatus.set('user_api_download', download) // stale runtime status is not a playback selection
  await assert.rejects(() => f.get({ musicInfo: info }), /primary unavailable/)
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].provider, undefined)
  f.appSetting['common.apiSource.wy'] = 'user_api_download'
  f.calls.length = 0
  const result = await f.get({ musicInfo: info })
  assert.equal(result.url, 'download')
  assert.deepEqual(f.calls.map(call => call.provider), [undefined, 'user_api_download'])
})

test('cross-platform playback searches only enabled platforms when origin is disabled', async() => {
  let searched
  const f = fixture(async(count, quality, source) => ({ url: source, type: quality }), async(query, options) => {
    searched = options.excludeSources
    return [{ ...song('kw_1'), source: 'kw' }, { ...song('kg_1'), source: 'kg' }]
  })
  f.appSetting['common.apiSource.tx'] = 'temp'
  f.appSetting['common.apiSource.kw'] = 'temp'
  const result = await f.get({ musicInfo: { ...song('tx_1'), source: 'tx' }, allowToggleSource: true })
  assert.equal(result.url, 'kg')
  assert.deepEqual(f.calls.map(call => call.source), ['kg'])
  assert.deepEqual(new Set(searched), new Set(['tx', 'kw']))
})

test('disabling a platform during its persistent cache read discards the old URL', async() => {
  const cache = deferred()
  const f = fixture(async() => { throw new Error('unexpected request') }, undefined, () => cache.promise)
  const pending = f.online.getMusicUrl({ musicInfo: song(), isRefresh: false, allowToggleSource: false })
  const rejected = assert.rejects(pending, /No custom source configured/)
  await flush()
  assert.equal(f.cachedReads.length, 1)
  f.appSetting['common.apiSource.kw'] = 'temp'
  cache.resolve('https://audio.test/old')
  await rejected
  assert.deepEqual(f.calls, [])
  assert.deepEqual(f.saves, [])
})

test('disabling a platform while a link request is pending rejects the late result', async() => {
  const gate = deferred()
  const f = fixture(() => gate.promise)
  const pending = f.get()
  const rejected = assert.rejects(pending, /Playback source changed/)
  await flush()
  assert.equal(f.calls.length, 1)
  f.appSetting['common.apiSource.kw'] = 'temp'
  gate.resolve({ url: 'https://audio.test/old', type: '128k' })
  await rejected
  assert.deepEqual(f.saves, [])
})


test('physical local playback is available with local source disabled; its old online link is not', async() => {
  const f = fixture(async() => { throw new Error('unexpected remote call') }, undefined, async() => 'https://audio.test/old-local')
  f.appSetting['common.apiSource.local'] = 'temp'
  const info = { ...song('local_1'), source: 'local', meta: { filePath: 'C:/fixture/music.ogg' } }
  assert.equal(await f.local.getMusicUrl({ musicInfo: info, isRefresh: false, allowToggleSource: false }), info.meta.filePath)
  await assert.rejects(() => f.utils.getOnlineOtherSourceMusicUrlByLocal(info, false), /No custom source configured/)
  assert.deepEqual(f.cachedReads, [])
  assert.deepEqual(f.calls, [])
})

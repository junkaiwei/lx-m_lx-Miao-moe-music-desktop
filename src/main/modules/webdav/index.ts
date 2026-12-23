/* eslint-disable require-atomic-updates */
// runWebDAV admits only one operation at a time through state.busy.
import getStore, { withStoreExclusive, protectStoreRecovery } from '@main/utils/store'
import { mergeSetting } from '@main/utils'
import { serializePublicConfig } from '@main/utils/credentials'
import { STORE_NAMES } from '@common/constants'
import { playlistDiff } from '@common/syncDiff'
import { createClient, type RemoteFile } from './client'
import { hash, normalizeData, normalizePlaylists, parseSnapshot, selectedSections, validateData } from './data'
import { planSync, type Baseline } from './plan'
import { WebDAVError } from './errors'
import { errorForTransport, getErrorInfo } from '@common/utils/errorMessage'
import { retainPrivatePlaylists, sharedPlaylistData } from '@common/privatePlaylists'
import { buildMobilePlaylists, parseMobilePlaylists } from './mobilePlaylists'
import { randomUUID } from 'node:crypto'
import { buildPlaylistBase, mergePlaylists, playlistContentDigest, type PlaylistBase } from './playlistMerge'
import { recoverPlaylistWrite, type AppliedPlaylistWrite, type PendingPlaylistWrite, type PlaylistWrite } from './playlistRecovery'

type Lists = LX.Sync.List.ListData
const playlistDigest = (data?: Lists) => data ? playlistContentDigest(data, hash) : hash(undefined)

const state = { busy: false }
const downloadSections = ['downloadHistory', 'downloadTasks'] as const
const isDownloadSection = (section: LX.WebDAV.Section) => downloadSections.some(item => item === section)
const hasDownloadTransition = (local: LX.WebDAV.Data, remote: LX.WebDAV.Data) => {
  const localHistoryIds = new Set(local.downloadHistory?.map(item => item.id))
  const localTaskIds = new Set(local.downloadTasks?.map(item => item.id))
  return (remote.downloadTasks?.some(item => localHistoryIds.has(item.id)) === true) ||
    (remote.downloadHistory?.some(item => localTaskIds.has(item.id)) === true)
}
interface Restored { dislike?: string, hashes?: Partial<Record<LX.WebDAV.Section, string>> }
// One bounded remote document. A 304 reuses its parsed data as well as its body.
let cached: { identity: string, file: RemoteFile, snapshot: LX.WebDAV.Snapshot, normalized: LX.WebDAV.Data, validated: Set<LX.WebDAV.Section>, hashes: Partial<Record<LX.WebDAV.Section, string>> } | undefined
let mobileCached: { identity: string, remoteFile: RemoteFile, parsed: ReturnType<typeof parseMobilePlaylists> } | undefined
const lastResult = (): LX.WebDAV.Result | null => getStore('webdav').get<LX.WebDAV.Result>('lastResult') ?? null
export const getWebDAVLastResult = (): LX.WebDAV.Result | null => {
  const result = lastResult()
  if (!result) return null
  try {
    const settings = global.lx.appSetting
    const { identity, targets } = syncTargets(settings)
    const pending = getStore('webdav').get<Pending>('pending') ?? {}
    const items: LX.WebDAV.ConflictSnapshot['items'] = {}
    for (const section of selectedSections(settings)) {
      const item = pending[targets[section]]?.[section]
      if (item) items[section] = item
    }
    return { ...result, conflictSnapshot: { identity, items } }
  } catch { return result }
}

const applyLocal = async(data: LX.WebDAV.Data, sections: LX.WebDAV.Section[], revision: string, checkSettings: () => void, localPlaylists?: Lists, playlistWrite?: AppliedPlaylistWrite & { target: string }) => withStoreExclusive(async() => {
  checkSettings()
  const restoreData = data.playlists && localPlaylists ? { ...data, playlists: retainPrivatePlaylists(data.playlists, localPlaylists) } : data
  const config = getStore(STORE_NAMES.APP_SETTINGS)
  const change = data.settings ? mergeSetting(config.get<LX.AppSetting>('setting') ?? global.lx.appSetting, data.settings) : undefined
  const next = change ? { ...config.snapshot(), setting: change.setting } : undefined
  let restored: Restored
  try {
    restored = await global.lx.worker.dbService.webdavRestore(global.lxDataPath, restoreData, next ? [{ name: 'config_v2.json', data: serializePublicConfig(next) }] : [], sections, revision, playlistWrite)
    protectStoreRecovery(null)
  } catch (error) {
    if (String(error).includes('backup:rollback_failed')) protectStoreRecovery(error instanceof Error ? error : new Error(String(error)))
    throw error
  }
  if (next && change) {
    config.acceptCommitted(next)
    restored.hashes = { ...restored.hashes, settings: hash(normalizeData({ settings: change.setting }, ['settings']).settings) }
  }
  // Notify renderers only after every selected section has committed.
  const notify = (action: () => void) => { try { action() } catch (error) { console.error('WebDAV committed notification failed', errorForTransport(error)) } }
  if (change) notify(() => { global.lx.event_app.config_committed(change.setting, change.updatedSettingKeys, change.updatedSetting) })
  if (restoreData.playlists) notify(() => { global.lx.event_list.list_data_restored(restoreData.playlists!) })
  if (restored.dislike !== undefined) notify(() => { global.lx.event_dislike.dislike_data_restored(restored.dislike!) })
  return restored
})

const connection = (settings: LX.AppSetting, directory: string): LX.WebDAV.Config => ({
  url: settings['sync.webdav.url'],
  username: settings['sync.webdav.username'],
  password: settings['sync.webdav.password'],
  directory,
})

export const readWebDAVSourceBackup = async(): Promise<string> => {
  const settings = global.lx.appSetting
  const client = createClient(connection(settings, settings['sync.webdav.playlistsDirectory']), 'user_apis.json')
  const { content } = await client.read()
  if (content == null) throw new WebDAVError('missing_remote')
  return content
}

type Pending = Record<string, LX.WebDAV.ConflictSnapshot['items']>
const syncTargets = (settings: LX.AppSetting) => {
  const client = createClient(connection(settings, settings['sync.webdav.directory']))
  const mobileClient = createClient(connection(settings, settings['sync.webdav.playlistsDirectory']), 'playlists.json')
  const targets = Object.fromEntries(selectedSections(settings).map(section => [section, hash(section === 'playlists' ? mobileClient.identity : client.identity)])) as Record<LX.WebDAV.Section, string>
  return { client, mobileClient, targets, identity: hash([client.identity, mobileClient.identity]) }
}

const conflictRows = <T>(local: T[], remote: T[], key: (value: T) => string, label: (value: T) => string, detail: (value: T) => string) => {
  const left = local.map(key)
  const right = remote.map(key)
  const diff = (values: T[], keys: string[], other: string[]) => {
    const counts = new Map<string, number>()
    for (const id of other) counts.set(id, (counts.get(id) ?? 0) + 1)
    const rows: T[] = []
    for (const [index, id] of keys.entries()) {
      const count = counts.get(id) ?? 0
      if (count) counts.set(id, count - 1)
      else if (rows.length < 15) rows.push(values[index])
    }
    return rows
  }
  const localRows = diff(local, left, right)
  const remoteRows = diff(remote, right, left)
  if (!localRows.length && !remoteRows.length) {
    const first = left.findIndex((id, index) => id !== right[index])
    if (first >= 0) {
      localRows.push(local[first])
      remoteRows.push(remote[first])
    }
  }
  const result = { local: localRows.map(label), remote: remoteRows.map(label) }
  for (const [i, row] of localRows.entries()) {
    if (i >= remoteRows.length || result.local[i] !== result.remote[i]) continue
    const before = detail(row)
    const after = detail(remoteRows[i])
    let first = 0
    while (first < before.length && before[first] === after[first]) first++
    const start = Math.max(0, first - 32)
    const excerpt = (value: string) => `${start ? '…' : ''}${value.slice(start, first + 45)}${value.length > first + 45 ? '…' : ''}`
    result.local[i] += ` · ${excerpt(before)}`
    result.remote[i] += ` · ${excerpt(after)}`
  }
  return result
}

const conflictDetail = (section: LX.WebDAV.Section, local: LX.WebDAV.Data, remote: LX.WebDAV.Data) => {
  if (section === 'dislike') {
    const lines = (raw?: string) => raw ? raw.split('\n') : []
    return conflictRows(lines(local.dislike), lines(remote.dislike), value => value, value => value.slice(0, 120) || '—', value => value)
  }
  if (section === 'downloadHistory' || section === 'downloadTasks') {
    return conflictRows(local[section] ?? [], remote[section] ?? [], hash, ({ id, metadata, status }) =>
      `${metadata.musicInfo.name.slice(0, 80)} · ${metadata.musicInfo.singer.slice(0, 80)} · ${metadata.quality} · ${metadata.fileName.slice(0, 80)} · ${status} · ${id.slice(-32)}`,
    value => JSON.stringify(value),
    )
  }
  const list = (data: LX.WebDAV.Data): string[] => {
    switch (section) {
      case 'playlists':
        return data.playlists ? [
          `♫ ${data.playlists.defaultList.length} / ♥ ${data.playlists.loveList.length}`,
          ...data.playlists.userList.slice(0, 15).map(item => `${item.name.slice(0, 120)} (${item.list.length})`),
        ] : []
      case 'settings':
        return Object.entries(data.settings ?? {}).filter(([key]) => local.settings?.[key as keyof LX.AppSetting] !== remote.settings?.[key as keyof LX.AppSetting])
          .slice(0, 25).map(([key, value]) => `${key}: ${String(value).slice(0, 120)}`)
    }
  }
  return { local: list(local), remote: list(remote) }
}

const recordError = (result: LX.WebDAV.Result, error: unknown, sections?: LX.WebDAV.Section[]) => {
  const known = error instanceof WebDAVError
  const { code } = known ? { code: error.code } : getErrorInfo(error)
  const errorCode = known || ['local_changed', 'downloads_running', 'invalid_data'].includes(code) ? code as LX.WebDAV.ErrorCode : 'local_error'
  if (sections?.length) (result.failures ??= []).push({ sections, error: errorCode })
  if (result.error) return
  result.error = errorCode
  result.sections = known ? error.sections ?? sections : sections
  if (known) {
    result.statusCode = error.statusCode
    if (error.cause) result.diagnostic = errorForTransport(error.cause).message
  } else result.diagnostic = errorForTransport(error).message
}

export const runWebDAV = async(operation: LX.WebDAV.Operation, resolution?: LX.WebDAV.Resolution, skipDownloadRestore = false): Promise<LX.WebDAV.Result> => {
  const result: LX.WebDAV.Result = { success: false, operation, time: Date.now(), uploaded: [], downloaded: [] }
  if (state.busy) return { ...result, error: 'busy' }
  state.busy = true
  try {
    const settings = { ...global.lx.appSetting }
    if (!['test', 'sync', 'upload', 'download', 'inspect', 'resolve'].includes(operation) || (operation === 'resolve' && !resolution)) throw new WebDAVError('invalid_config')
    if (operation !== 'test' && !settings['sync.webdav.enable']) throw new WebDAVError('disabled')
    const { client, mobileClient, targets, identity } = syncTargets(settings)
    if (operation === 'test') {
      if (selectedSections(settings).some(section => section !== 'playlists') || !settings['sync.webdav.playlists']) await client.test()
      if (settings['sync.webdav.playlists']) await mobileClient.test()
    } else {
      let sections = selectedSections(settings)
      const configuredSections = sections
      if (!sections.length) throw new WebDAVError('empty_selection')
      let primarySections = sections.filter(section => section !== 'playlists')
      let syncPlaylists = sections.includes('playlists')
      const manual = operation === 'upload' || operation === 'download'
      const independent = operation === 'sync' || operation === 'resolve'
      const verifyFresh = operation === 'inspect' || operation === 'resolve'
      const storage = getStore('webdav')
      const cacheIdentity = hash([client.identity, settings['sync.webdav.password']])
      const mobileCacheIdentity = hash([mobileClient.identity, settings['sync.webdav.password']])
      if (cached?.identity !== cacheIdentity) cached = undefined
      if (mobileCached?.identity !== mobileCacheIdentity) mobileCached = undefined
      const baseline = storage.get<{ identity: string, data: Baseline }>('baseline')
      const legacy = baseline?.identity === identity || baseline?.identity === hash(client.identity) ? baseline.data : {}
      const baselines = storage.get<Record<string, Baseline>>('baselineTargets') ?? {}
      const pending = storage.get<Pending>('pending') ?? {}
      const previous: Baseline = Object.fromEntries(sections.map(section => [
        section, baselines[targets[section]]?.[section] ?? legacy[section],
      ]))
      const next = { ...previous }
      const playlistTarget = targets.playlists
      const playlistConfirmTarget = hash([playlistTarget, settings['sync.webdav.password']])
      const playlistBases = storage.get<Record<string, PlaylistBase>>('playlistBases') ?? {}
      let playlistWrites = storage.get<Record<string, PendingPlaylistWrite>>('playlistWrites') ?? {}
      let playlistWrite: PendingPlaylistWrite | undefined = playlistWrites[playlistTarget]
      let playlistBasesDirty = false
      const persistWrite = async(value?: PendingPlaylistWrite) => {
        const { [playlistTarget]: _existing, ...updated } = playlistWrites
        if (value) updated[playlistTarget] = value
        await storage.set('playlistWrites', updated)
        playlistWrites = updated
        playlistWrite = value
      }
      const captured = await global.lx.worker.dbService.webdavRead(sections, playlistWrite ? playlistTarget : undefined)
      const raw = { ...captured.data, ...(sections.includes('settings') ? { settings } : {}) }
      const sharedRaw = raw.playlists ? { ...raw, playlists: sharedPlaylistData(raw.playlists) } : raw
      validateData(sharedRaw, sections)
      const local = normalizeData(sharedRaw, sections)
      const localHashes = Object.fromEntries(sections.map(section => [section, hash(local[section])]))
      let mobileFile: RemoteFile | undefined
      let mobileParsed: ReturnType<typeof parseMobilePlaylists> | undefined
      if (syncPlaylists) {
        try {
          mobileFile = await mobileClient.read(verifyFresh || playlistWrite ? undefined : mobileCached?.remoteFile)
          mobileParsed = mobileFile.unchanged && mobileCached ? mobileCached.parsed : mobileFile.content == null ? undefined : parseMobilePlaylists(mobileFile.content)
          mobileCached = mobileParsed ? { identity: mobileCacheIdentity, remoteFile: mobileFile, parsed: mobileParsed } : undefined
        } catch (error) {
          mobileCached = undefined
          if (manual) throw error
          recordError(result, error, ['playlists'])
          syncPlaylists = false
        }
      }
      let remoteFile: RemoteFile = { content: null }
      let remote: LX.WebDAV.Snapshot = { type: 'lx-music-webdav', version: 1, updatedAt: 0, data: {} }
      let normalized: LX.WebDAV.Data = {}
      let validated = new Set<LX.WebDAV.Section>()
      let legacyPlaylists: LX.Sync.List.ListData | undefined
      const canReadLegacy = syncPlaylists && !mobileParsed && !previous.playlists && (!playlistWrite || (!playlistWrite.confirmed && playlistWrite.beforeRemoteMissing && !playlistWrite.retry))
      const readPrimary = primarySections.length > 0 || canReadLegacy
      if (readPrimary) {
        try {
          remoteFile = await client.read(verifyFresh ? undefined : cached?.file)
          remote = remoteFile.unchanged && cached ? cached.snapshot : remoteFile.content == null ? remote : parseSnapshot(remoteFile.content)
          normalized = remoteFile.unchanged && cached ? cached.normalized : {}
          validated = remoteFile.unchanged && cached ? cached.validated : new Set<LX.WebDAV.Section>()
          const unchecked = primarySections.filter(section => !validated.has(section))
          validateData(remote.data, unchecked)
          Object.assign(normalized, normalizeData(remote.data, unchecked))
          for (const section of unchecked) validated.add(section)
          cached = { identity: cacheIdentity, file: remoteFile, snapshot: remote, normalized, validated, hashes: remoteFile.unchanged && cached ? cached.hashes : {} }
        } catch (error) {
          cached = undefined
          if (manual) throw error
          recordError(result, error, [...primarySections, ...(canReadLegacy ? ['playlists' as const] : [])])
          primarySections = []
          if (canReadLegacy) syncPlaylists = false
        }
      }
      if (syncPlaylists && canReadLegacy && remote.data.playlists !== undefined) {
        try {
          // The legacy field is only relevant while the mobile document is absent.
          const rawPlaylists = remote.data.playlists
          if (!rawPlaylists || !Array.isArray(rawPlaylists.userList) || rawPlaylists.userList.some(list => !list || typeof list !== 'object')) throw new WebDAVError('invalid_data', ['playlists'])
          legacyPlaylists = sharedPlaylistData(rawPlaylists)
          validateData({ playlists: legacyPlaylists }, ['playlists'])
          legacyPlaylists = normalizePlaylists(legacyPlaylists)
        } catch (error) {
          if (manual) throw error
          recordError(result, error, ['playlists'])
          syncPlaylists = false
        }
      }
      sections = configuredSections.filter(section => section === 'playlists' ? syncPlaylists : primarySections.includes(section))
      const remoteData: LX.WebDAV.Data = { ...Object.fromEntries(primarySections.map(section => [section, normalized[section]])), ...(syncPlaylists ? { playlists: mobileParsed?.playlists ?? legacyPlaylists } : {}) }
      const missingPrimary = primarySections.length > 0 && remoteFile.content == null
      const missingPlaylists = syncPlaylists && !remoteData.playlists && primarySections.length === 0
      if (operation === 'download' && (missingPrimary || missingPlaylists)) throw new WebDAVError('missing_remote')
      const remoteHashes = remoteFile.unchanged && cached ? { ...cached.hashes } : {}
      if (syncPlaylists) remoteHashes.playlists = hash(remoteData.playlists)
      for (const section of sections) remoteHashes[section] ??= hash(remoteData[section])
      if (readPrimary && cached) cached.hashes = remoteHashes
      const hashes: Baseline = Object.fromEntries(sections.map(section => [section, { local: localHashes[section], remote: remoteHashes[section]! }]))
      const plan = planSync(manual ? operation : 'sync', local, remoteData, previous, sections, hashes)
      if (plan.missing.length) throw new WebDAVError('missing_sections', plan.missing)
      const conflicts = new Set(plan.conflicts)
      for (const section of sections) {
        if (!manual && pending[targets[section]]?.[section] && localHashes[section] !== remoteHashes[section]) conflicts.add(section)
      }
      const base = playlistBases[playlistTarget]
      const usableBase = base && base.local === previous.playlists?.local && base.remote === previous.playlists?.remote ? base : undefined
      const playlistVersion = () => hash([usableBase, playlistWrite, captured.appliedPlaylistWrite?.id])
      const beforePlaylist = local.playlists
      const remotePlaylist = remoteData.playlists
      const decidePlaylist = (choices?: ReadonlyMap<string, 'local' | 'remote'>) => {
        if (manual || !syncPlaylists || !beforePlaylist) return
        if (playlistWrite) {
          const recovered = recoverPlaylistWrite(playlistWrite, captured.appliedPlaylistWrite, beforePlaylist, remotePlaylist, choices)
          if (recovered.action !== 'replan') return recovered
        }
        if (!remotePlaylist) return
        if (playlistDigest(beforePlaylist) === playlistDigest(remotePlaylist)) {
          return { action: 'complete' as const, playlists: beforePlaylist }
        }
        if (usableBase && plan.conflicts.includes('playlists')) {
          return { action: 'merge' as const, ...mergePlaylists(usableBase, beforePlaylist, remotePlaylist, hash, choices) }
        }
      }
      let playlistDecision = decidePlaylist()
      function playlistDetails(decision: typeof playlistDecision): LX.WebDAV.PlaylistConflict[] | undefined {
        if (decision?.action === 'merge') return decision.conflicts.length ? decision.conflicts : undefined
        if (decision?.action === 'review' && remotePlaylist) {
          return [{
            id: hash('interrupted-playlist-write'),
            kind: 'recovery',
            title: '上次写入结果无法确认',
            local: '保留本机歌单，覆盖云端',
            remote: '使用当前云端歌单，覆盖本机',
          }]
        }
      }
      let fineDetails = playlistDetails(playlistDecision)
      let nextPlaylist: Lists | undefined
      let recoveryAncestor: PlaylistWrite | undefined
      const selectPlaylistDecision = () => {
        if (playlistDecision?.action === 'complete' || (playlistDecision?.action === 'merge' && !playlistDecision.conflicts.length)) {
          nextPlaylist = playlistDecision.playlists
          recoveryAncestor = 'knownWrite' in playlistDecision ? playlistDecision.knownWrite : undefined
        }
      }
      if (playlistDecision) {
        if ((fineDetails !== undefined && fineDetails.length > 0) || playlistDecision.action === 'review') conflicts.add('playlists')
        else {
          conflicts.delete('playlists')
          if (operation === 'sync') selectPlaylistDecision()
        }
      }

      // A task can become history without changing ID. Restoring only one side
      // of that move can suppress the incoming row, then delete the retained one.
      const coupledDownloads = !manual && downloadSections.every(section => sections.includes(section)) &&
        hasDownloadTransition(local, remoteData) &&
        (downloadSections.some(section => conflicts.has(section)) ||
          ([plan.upload, plan.download].some(direction => direction.some(isDownloadSection)) &&
            ![plan.upload, plan.download].some(direction => downloadSections.every(section => direction.includes(section)))))
      if (coupledDownloads) for (const section of downloadSections) conflicts.add(section)
      const version = (section: LX.WebDAV.Section): LX.WebDAV.ConflictVersion => ({
        local: localHashes[section],
        remote: remoteHashes[section]!,
        remoteMissing: remoteData[section] === undefined,
        ...(section === 'playlists' ? { target: playlistConfirmTarget, base: playlistVersion() } : {}),
      })
      const setPending = (section: LX.WebDAV.Section, value?: LX.WebDAV.ConflictVersion) => {
        const items = pending[targets[section]] ??= {}
        if (value) items[section] = value
        else {
          const { [section]: _removed, ...remaining } = items
          pending[targets[section]] = remaining
        }
      }
      for (const section of sections) {
        if (conflicts.has(section)) setPending(section, version(section))
        else if (localHashes[section] === remoteHashes[section] || (section === 'playlists' && playlistDecision)) setPending(section)
      }
      const publishConflicts = () => {
        const items: LX.WebDAV.ConflictSnapshot['items'] = {}
        const details: NonNullable<LX.WebDAV.Result['conflictDetails']> = {}
        for (const section of configuredSections.filter(item => !sections.includes(item))) {
          const existing = pending[targets[section]]?.[section]
          if (existing) items[section] = existing
        }
        for (const section of conflicts) {
          items[section] = pending[targets[section]]?.[section] ?? version(section)
          if (operation === 'inspect' || operation === 'resolve') details[section] = conflictDetail(section, local, remoteData)
        }
        result.conflictSnapshot = { identity, items, ...(coupledDownloads && downloadSections.every(section => conflicts.has(section)) ? { coupledDownloads: true } : {}) }
        result.conflictDetails = details
        if (conflicts.has('playlists') && (operation === 'inspect' || operation === 'resolve')) {
          result.playlistConflicts = fineDetails
          if (playlistDecision?.action === 'merge') result.playlistMergeSummary = playlistDecision.changes
        }
        if (conflicts.has('playlists') && local.playlists && remoteData.playlists) result.diff = playlistDiff(local.playlists, remoteData.playlists)
      }
      const upload = plan.upload.filter(section => !conflicts.has(section) && (section !== 'playlists' || !playlistDecision))
      const download = plan.download.filter(section => !conflicts.has(section) && (section !== 'playlists' || !playlistDecision))
      if (operation === 'resolve' || operation === 'inspect') {
        upload.length = 0
        download.length = 0
      }
      if (operation === 'resolve' && resolution) {
        const chosen = Object.keys(resolution.selection) as LX.WebDAV.Section[]
        if (resolution.playlistChoices && !chosen.includes('playlists')) chosen.push('playlists')
        const matches = (section: LX.WebDAV.Section, direction?: 'local' | 'remote') => {
          if (!sections.includes(section)) return false
          const expected = resolution.expected.items[section]
          const current = version(section)
          const sameTarget = section === 'playlists' && expected?.target !== undefined
            ? expected.target === current.target && expected.base === current.base
            : resolution.expected.identity === identity && (section !== 'playlists' || !fineDetails)
          return !!expected && sameTarget && expected.local === current.local && expected.remote === current.remote &&
            expected.remoteMissing === current.remoteMissing && (direction !== 'remote' || !current.remoteMissing)
        }
        const linkedChoice = coupledDownloads || resolution.expected.coupledDownloads === true
        if (chosen.some(isDownloadSection) && linkedChoice) {
          const direction = resolution.selection.downloadHistory
          if (!coupledDownloads || !resolution.expected.coupledDownloads || !direction ||
            direction !== resolution.selection.downloadTasks || !downloadSections.every(section => matches(section, direction))) {
            recordError(result, new WebDAVError('remote_changed'), [...downloadSections])
          } else {
            (direction === 'local' ? upload : download).push(...downloadSections)
          }
        }
        for (const section of chosen) {
          if (linkedChoice && isDownloadSection(section)) continue
          const direction = resolution.selection[section]
          if (!matches(section, direction) || (section === 'playlists' && !conflicts.has(section))) {
            recordError(result, new WebDAVError('remote_changed'), [section])
            continue
          }
          if (!conflicts.has(section)) continue
          if (section === 'playlists' && fineDetails) {
            const entries = Object.entries(resolution.playlistChoices ?? {})
            const choices = new Map(entries)
            if (direction !== undefined || choices.size !== fineDetails.length || fineDetails.some(conflict => !['local', 'remote'].some(side => side === choices.get(conflict.id)))) {
              recordError(result, new WebDAVError('remote_changed'), [section])
            } else if (playlistDecision?.action === 'review') {
              nextPlaylist = choices.get(hash('interrupted-playlist-write')) === 'remote' ? remotePlaylist : beforePlaylist
              if (playlistWrite) {
                const { retry, ...unresolved } = playlistWrite
                recoveryAncestor = retry ?? unresolved
              }
            } else {
              playlistDecision = decidePlaylist(choices)
              selectPlaylistDecision()
              if (!nextPlaylist) recordError(result, new WebDAVError('remote_changed'), [section])
            }
          } else if (direction === 'local') upload.push(section)
          else if (direction === 'remote') download.push(section)
          else recordError(result, new WebDAVError('remote_changed'), [section])
        }
      }

      if (skipDownloadRestore && independent) {
        const blocked: LX.WebDAV.Section[] = download.filter(section => section === 'downloadHistory' || section === 'downloadTasks')
        if (blocked.length) {
          recordError(result, new WebDAVError('downloads_running'), blocked)
          download.splice(0, download.length, ...download.filter(section => !blocked.includes(section)))
        }
      }

      const checkTarget = () => {
        if ((Object.keys(settings) as Array<keyof LX.AppSetting>).some(key => key.startsWith('sync.webdav.') && settings[key] !== global.lx.appSetting[key])) throw new WebDAVError('local_changed')
      }
      const checkPlaylistTarget = () => {
        const current = global.lx.appSetting
        if (!current['sync.webdav.enable'] || !current['sync.webdav.playlists'] ||
            hash([hash(createClient(connection(current, current['sync.webdav.playlistsDirectory']), 'playlists.json').identity), current['sync.webdav.password']]) !== playlistConfirmTarget) throw new WebDAVError('local_changed')
      }
      const checkGroupTarget = (group: LX.WebDAV.Section[]) => { group.length === 1 && group[0] === 'playlists' ? checkPlaylistTarget() : checkTarget() }
      const checkSettings = () => {
        checkTarget()
        if (hash(normalizeData({ settings: global.lx.appSetting }, ['settings']).settings) !== localHashes.settings) throw new WebDAVError('local_changed')
      }
      const checkLocal = async(group: LX.WebDAV.Section[]) => {
        checkGroupTarget(group)
        if (group.includes('settings')) checkSettings()
        if (group.some(section => section !== 'settings') && await global.lx.worker.dbService.webdavRevision(group) !== expectedRevision(group)) throw new WebDAVError('local_changed')
        checkGroupTarget(group)
        if (group.includes('settings')) checkSettings()
      }
      const expectedRevision = (group: LX.WebDAV.Section[]) => independent ? captured.revisions[group[0]] : captured.revision
      const safeRun = async(group: LX.WebDAV.Section[], run: () => Promise<void>) => {
        if (!group.length) return
        try {
          await checkLocal(independent ? group : sections)
          await run()
        } catch (error) {
          if (!independent) throw error
          recordError(result, error, group)
        }
      }
      const saveBaseline = async() => {
        for (const section of sections) {
          const value = next[section]
          const key = targets[section]
          if (value) (baselines[key] ??= {})[section] = value
        }
        // Mirror the current target for existing callers; keep other targets separately.
        if (playlistBasesDirty) {
          await storage.set('playlistBases', playlistBases)
          playlistBasesDirty = false
        }
        await storage.set('baselineTargets', baselines)
        await storage.set('baseline', { identity, data: next })
        await storage.set('pending', pending)
      }
      const rememberPlaylist = (content: Lists, localHash: string, remoteHash: string) => {
        playlistBases[playlistTarget] = buildPlaylistBase(content, localHash, remoteHash, hash)
        playlistBasesDirty = true
        next.playlists = { local: localHash, remote: remoteHash }
        conflicts.delete('playlists')
        setPending('playlists')
      }
      const finishPlaylist = async(content: Lists, localHash: string, remoteHash: string) => {
        rememberPlaylist(content, localHash, remoteHash)
        await saveBaseline()
        if (playlistWrite) await persistWrite()
        if (playlistDecision?.action === 'merge') result.playlistsMerged = true
      }
      const completed = async(group: LX.WebDAV.Section[], restored?: Restored) => {
        for (const section of group) {
          next[section] = restored
            ? { local: restored.hashes?.[section] ?? (section === 'dislike' ? hash(restored.dislike) : remoteHashes[section]!), remote: remoteHashes[section]! }
            : { local: localHashes[section], remote: localHashes[section] }
          if (section === 'playlists' && remoteData.playlists && restored) {
            rememberPlaylist(remoteData.playlists, next.playlists!.local, next.playlists!.remote)
          }
          conflicts.delete(section)
          setPending(section)
        }
        await saveBaseline()
        if (group.includes('playlists')) {
          if (playlistWrite) await persistWrite()
          if (playlistDecision?.action === 'merge') result.playlistsMerged = true
        }
      }

      if (operation !== 'inspect') {
        const migratingPlaylist = syncPlaylists && !mobileParsed && remoteData.playlists !== undefined
        for (const section of sections) {
          if (section === 'playlists') continue
          if (localHashes[section] === remoteHashes[section]) next[section] = hashes[section]
        }
        if (independent) await saveBaseline()
        const playlistEligible = syncPlaylists && beforePlaylist !== undefined &&
          (nextPlaylist !== undefined || (operation !== 'resolve' && !conflicts.has('playlists')) || upload.includes('playlists') || download.includes('playlists'))
        let playlistApply: (AppliedPlaylistWrite & { target: string }) | undefined
        if (playlistEligible && beforePlaylist) {
          const wantsUpload = upload.includes('playlists')
          const wantsDownload = download.includes('playlists')
          const merged = nextPlaylist
          const chosen = merged ?? (wantsUpload ? beforePlaylist : remotePlaylist)
          const write = chosen !== undefined && (wantsUpload || (merged !== undefined && playlistDigest(chosen) !== playlistDigest(remotePlaylist)) ||
            (operation === 'resolve' ? migratingPlaylist && wantsDownload : migratingPlaylist || mobileParsed?.containsPrivate === true))
          const restore = chosen !== undefined && (wantsDownload || (merged !== undefined && playlistDigest(chosen) !== playlistDigest(beforePlaylist)))
          const restoreIndex = download.indexOf('playlists')
          if (restoreIndex >= 0) download.splice(restoreIndex, 1)
          if (chosen && (write || restore || merged !== undefined || localHashes.playlists === remoteHashes.playlists)) {
            await safeRun(['playlists'], async() => {
              if (write) {
                const content = JSON.stringify(buildMobilePlaylists(mobileParsed?.file, chosen))
                const priorWrite = playlistWrite
                const id = randomUUID()
                const plannedDigest = playlistDigest(chosen)
                const prepared: PendingPlaylistWrite = {
                  id,
                  confirmed: false,
                  beforeLocal: buildPlaylistBase(beforePlaylist, localHashes.playlists, localHashes.playlists, hash),
                  beforeRemote: playlistDigest(remotePlaylist),
                  beforeRemoteMissing: mobileFile?.content == null,
                  planned: buildPlaylistBase(chosen, plannedDigest, plannedDigest, hash),
                  retry: recoveryAncestor,
                }
                await persistWrite(prepared)
                try {
                  await checkLocal(independent ? ['playlists'] : sections)
                } catch (error) {
                  await persistWrite(priorWrite)
                  throw error
                }
                let file: RemoteFile
                try {
                  file = await mobileClient.write(content, mobileFile!)
                } catch (error) {
                  if (error instanceof WebDAVError && (error.code === 'remote_changed' || error.code === 'missing_validator')) {
                    await persistWrite(priorWrite)
                    if (error.code === 'remote_changed') {
                      mobileCached = undefined
                      await (async() => {
                        const fresh = await mobileClient.read()
                        remoteData.playlists = fresh.content == null ? undefined : parseMobilePlaylists(fresh.content).playlists
                        refreshConflict('playlists')
                        fineDetails = undefined
                      })().catch(() => {})
                    }
                  }
                  throw error
                }
                await persistWrite({ ...prepared, confirmed: true })
                mobileCached = { identity: mobileCacheIdentity, remoteFile: file, parsed: parseMobilePlaylists(content) }
                result.uploaded.push('playlists')
                await checkLocal(independent ? ['playlists'] : sections)
                remoteHashes.playlists = hash(chosen)
              }
              if (restore) {
                const appliedDigest = playlistDigest(chosen)
                const appliedBase = buildPlaylistBase(chosen, appliedDigest, appliedDigest, hash)
                if (!playlistWrite) {
                  // The same receipt covers a local restore whose SQLite commit
                  // succeeds just before the main process loses the result.
                  await persistWrite({
                    id: randomUUID(),
                    confirmed: true,
                    beforeLocal: buildPlaylistBase(beforePlaylist, localHashes.playlists, localHashes.playlists, hash),
                    beforeRemote: playlistDigest(remotePlaylist),
                    beforeRemoteMissing: false,
                    planned: appliedBase,
                  })
                }
                playlistApply = { id: playlistWrite!.id, target: playlistTarget, base: appliedBase }
                remoteData.playlists = chosen
                download.push('playlists')
              } else {
                const lHash = localHashes.playlists
                const rHash = remoteHashes.playlists!
                if (!usableBase || lHash !== usableBase.local || rHash !== usableBase.remote || playlistWrite !== undefined || conflicts.has('playlists')) {
                  await finishPlaylist(chosen, lHash, rHash)
                }
              }
            })
          }
        }
        const primaryUpload = upload.filter(section => section !== 'playlists')
        if (primaryUpload.length) {
          try {
            const unchanged: LX.WebDAV.Section[] = []
            const downloadUploads = primaryUpload.filter(isDownloadSection)
            await safeRun(downloadUploads, async() => { unchanged.push(...downloadUploads) })
            for (const section of primaryUpload.filter(section => !isDownloadSection(section))) {
              await safeRun([section], async() => { unchanged.push(section) })
            }
            if (unchanged.length) {
              checkTarget()
              const values = Object.fromEntries(unchanged.map(section => [section, local[section]]))
              const snapshot: LX.WebDAV.Snapshot = { ...remote, updatedAt: Date.now(), data: { ...remote.data, ...values } }
              const file = await client.write(JSON.stringify(snapshot), remoteFile)
              cached = { identity: cacheIdentity, file, snapshot, normalized: { ...normalized, ...values }, validated, hashes: { ...remoteHashes, ...Object.fromEntries(unchanged.map(section => [section, localHashes[section]])) } }
              result.uploaded.push(...unchanged)
              await completed(unchanged)
            }
          } catch (error) {
            if (error instanceof WebDAVError && error.code === 'remote_changed') {
              cached = undefined
              // The shared document changed. Unrelated playlist downloads may still proceed.
              download.splice(0, download.length, ...download.filter(section => section === 'playlists'))
              await (async() => {
                const fresh = await client.read()
                const data = fresh.content == null ? {} : parseSnapshot(fresh.content).data
                validateData(data, primarySections)
                Object.assign(remoteData, Object.fromEntries(primarySections.map(section => [section, normalizeData(data, [section])[section]])))
                for (const section of primarySections) if (remoteHashes[section] !== hash(remoteData[section])) refreshConflict(section)
              })().catch(() => {})
            }
            if (!independent) throw error
            recordError(result, error, primaryUpload)
          }
        }
        if (download.length) {
          await getStore('webdav-local-backup').override({ type: 'lx-music-webdav', version: 1, updatedAt: Date.now(), data: Object.fromEntries(download.map(section => [section, section === 'settings' ? local.settings : raw[section]])) })
          const groups = independent
            ? [download.filter(section => section === 'downloadHistory' || section === 'downloadTasks'), ...download.filter(section => section !== 'downloadHistory' && section !== 'downloadTasks').map(section => [section])]
            : [download]
          for (const group of groups) {
            await safeRun(group, async() => {
              const restored = await applyLocal(
                Object.fromEntries(group.map(section => [section, remoteData[section]])),
                independent ? group : sections, expectedRevision(independent ? group : sections),
                group.includes('settings') ? checkSettings : () => { checkGroupTarget(group) }, raw.playlists, group.includes('playlists') ? playlistApply : undefined,
              )
              result.downloaded.push(...group)
              await completed(group, restored)
            })
          }
        }
        await saveBaseline()
      } else {
        await storage.set('pending', pending)
      }
      publishConflicts()
      if (conflicts.size && !result.error && operation !== 'inspect') recordError(result, new WebDAVError('conflict', Array.from(conflicts)))
      result.uploaded.sort((a, b) => sections.indexOf(a) - sections.indexOf(b))
      result.downloaded.sort((a, b) => sections.indexOf(a) - sections.indexOf(b))

      function refreshConflict(section: LX.WebDAV.Section) {
        remoteHashes[section] = hash(remoteData[section])
        if (localHashes[section] !== remoteHashes[section] && (conflicts.has(section) ||
          planSync('sync', local, remoteData, previous, [section]).conflicts.length)) {
          conflicts.add(section)
          setPending(section, version(section))
        } else if (localHashes[section] === remoteHashes[section]) {
          conflicts.delete(section)
          setPending(section)
        }
      }
    }
    result.success = !result.error
  } catch (error) {
    recordError(result, error)
  }
  result.time = Date.now()
  try {
    result.lastSuccess = result.success && operation !== 'test' && operation !== 'inspect' ? result.time : lastResult()?.lastSuccess
    if (operation !== 'inspect') {
      const { conflictDetails: _details, conflictSnapshot: _snapshot, diff: _diff, playlistConflicts: _playlistConflicts, playlistMergeSummary: _summary, ...status } = result
      await getStore('webdav').set('lastResult', status)
    }
  } catch { /* Still returned to the caller. */ } finally { state.busy = false }
  return result
}

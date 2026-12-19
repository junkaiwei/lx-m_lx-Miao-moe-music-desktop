import {
  parsePlatformPlaylistPreferences,
  type PlatformPlaylistPreference,
  type PlatformPlaylistPreferences,
  type PlatformPlaylistSource,
} from '@common/platformPlaylistPreferences'
import { capturePlaylistPreferencesConnection, isPlaylistPreferencesConnection, type PendingPlaylistPreferences } from '@common/desktopPlaylistPrefs'
import { userLists } from '@renderer/store/list/listManage/state'
import { appSetting } from '@renderer/store/setting'
import { getListUpdateInfo, setListAutoUpdate } from './data'
import { runWebDAVPlaylistPreferences } from './ipc'
import { getPlaylistWritebackPreference, setPlaylistWriteback } from './playlistWriteback'
import { readPlatformSelection } from './platformSyncSelection'

const sources = new Set<string>(['wy', 'tx', 'kg', 'kw', 'mg'])
const sourceId = (list: LX.List.UserListInfo) =>
  list.source && sources.has(list.source) && list.sourceListId && !list.sourceListId.startsWith('board__')
    ? { source: list.source as PlatformPlaylistSource, remoteId: list.sourceListId } : undefined
const entryKey = ({ source, remoteId }: Pick<PlatformPlaylistPreference, 'source' | 'remoteId'>) => source + ':' + remoteId

const collectLists = () => {
  const lists = new Map<string, Array<{ list: LX.List.UserListInfo, target: Pick<PlatformPlaylistPreference, 'source' | 'remoteId'> }>>()
  for (const list of userLists) {
    const target = sourceId(list)
    if (!target) continue
    const key = entryKey(target)
    const matches = lists.get(key) ?? []
    matches.push({ list, target })
    lists.set(key, matches)
  }
  return lists
}

export const uploadPlaylistPreferences = async() => {
  const updates = await getListUpdateInfo()
  const entries: PlatformPlaylistPreference[] = []
  const explicitAutoUpdate: string[] = []
  for (const matches of collectLists().values()) {
    if (matches.length !== 1) throw new Error('存在多个列表绑定到同一个平台歌单，无法安全备份')
    const { list, target } = matches[0]
    const { source, remoteId } = target
    const binding = await getPlaylistWritebackPreference(list.id, source, remoteId)
    const entry: PlatformPlaylistPreference = { source, remoteId, autoUpdate: updates[list.id]?.isAutoUpdate ?? false }
    if (Object.hasOwn(updates, list.id)) explicitAutoUpdate.push(entryKey(target))
    if (binding) entry.writeback = { enabled: binding.enabled, ownerId: binding.ownerId }
    entries.push(entry)
  }
  const data = parsePlatformPlaylistPreferences({
    type: 'lx-platform-playlist-preferences',
    version: 1,
    selection: readPlatformSelection(appSetting['sync.platform.selection']),
    entries,
  })
  await runWebDAVPlaylistPreferences({ action: 'upload', data, explicitAutoUpdate })
}

const createRestoreGuard = () => {
  const connection = capturePlaylistPreferencesConnection(appSetting)
  return () => {
    if (!isPlaylistPreferencesConnection(appSetting, connection)) throw Object.assign(new Error('local_changed'), { code: 'local_changed' })
  }
}

export const applyPlaylistPreferences = async(pending: PendingPlaylistPreferences, check = createRestoreGuard()) => {
  check()
  const data: PlatformPlaylistPreferences = pending.data
  const applied: string[] = []
  let selectionApplied = !Object.keys(data.selection).length
  if (!selectionApplied) {
    try {
      const previous = appSetting['sync.platform.selection']
      const selection = JSON.stringify({ ...readPlatformSelection(previous), ...data.selection })
      check()
      await runWebDAVPlaylistPreferences({ action: 'saveSelection', revision: pending.revision, previous, selection })
      check()
      selectionApplied = true
    } catch { check() }
  }
  for (const entry of data.entries) {
    check()
    const key = entryKey(entry)
    const matches = collectLists().get(key)
    if (matches?.length !== 1) continue
    const { list } = matches[0]
    try {
      if (entry.writeback) {
        await setPlaylistWriteback(list.id, entry.writeback.enabled, {
          source: entry.source, remoteId: entry.remoteId, ownerId: entry.writeback.ownerId, check,
        })
      }
      check()
      // Do not apply a setting if the list was removed/rebound during account verification.
      const current = collectLists().get(key)
      if (current?.length !== 1 || current[0].list.id !== list.id) continue
      await setListAutoUpdate(list.id, entry.autoUpdate, { revision: pending.revision, check })
      check()
      applied.push(key)
    } catch { check() }
  }
  check()
  await runWebDAVPlaylistPreferences({ action: 'finish', revision: pending.revision, selectionApplied, applied })
  check()
  return { restored: applied.length, pending: data.entries.length - applied.length, selectionPending: !selectionApplied }
}

export const restorePlaylistPreferences = async(retry: boolean) => {
  const check = createRestoreGuard()
  const pending = await runWebDAVPlaylistPreferences({ action: retry ? 'pending' : 'download' })
  check()
  return pending ? applyPlaylistPreferences(pending, check) : { restored: 0, pending: 0, selectionPending: false }
}

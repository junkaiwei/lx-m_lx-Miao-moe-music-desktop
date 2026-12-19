import { createHash, randomUUID } from 'node:crypto'
import getStore from '@main/utils/store'
import { DATA_KEYS, STORE_NAMES } from '@common/constants'
import { parsePlatformPlaylistPreferences, PLATFORM_PLAYLIST_PREFERENCES_FILE, type PlatformPlaylistPreference } from '@common/platformPlaylistPreferences'
import { capturePlaylistPreferencesConnection, isPlaylistPreferencesConnection, type PendingPlaylistPreferences, type PlaylistPreferencesAction } from '@common/desktopPlaylistPrefs'
import { createClient } from './client'
import { WebDAVError } from './errors'

let busy = false
const entryKey = (entry: PlatformPlaylistPreference) => entry.source + ':' + entry.remoteId

const validated = (input: unknown) => {
  try { return parsePlatformPlaylistPreferences(input) } catch { throw new WebDAVError('invalid_data') }
}

export const runWebDAVPlaylistPreferences = async(params: PlaylistPreferencesAction): Promise<PendingPlaylistPreferences | undefined> => {
  const store = getStore('webdav')
  if (busy) throw new WebDAVError('busy')
  busy = true
  try {
    const settings = { ...global.lx.appSetting }
    const connection = capturePlaylistPreferencesConnection(settings)
    const client = createClient({
      url: settings['sync.webdav.url'],
      username: settings['sync.webdav.username'],
      password: settings['sync.webdav.password'],
      directory: settings['sync.webdav.playlistsDirectory'],
    }, PLATFORM_PLAYLIST_PREFERENCES_FILE)
    // Use the normalized file URL and account name, never the password or raw connection settings.
    const scope = createHash('sha256').update(client.identity).digest('hex')
    const pendingKey = 'playlistPreferencesPending:' + scope
    const pending = store.get<PendingPlaylistPreferences | null | undefined>(pendingKey)
    const isCurrent = (current: LX.AppSetting, revision: string) =>
      isPlaylistPreferencesConnection(current, connection) &&
      store.get<PendingPlaylistPreferences | null | undefined>(pendingKey)?.revision === revision
    if (params.action === 'pending') return pending ?? undefined
    if (params.action === 'saveSelection') {
      if (!isCurrent(global.lx.appSetting, params.revision)) throw new WebDAVError('local_changed')
      const applied = await global.lx.event_app.update_config({ 'sync.platform.selection': params.selection }, current =>
        isCurrent(current, params.revision) && current['sync.platform.selection'] === params.previous)
      if (!applied) throw new WebDAVError('local_changed')
      return
    }
    if (params.action === 'saveAutoUpdate') {
      if (!isCurrent(global.lx.appSetting, params.revision)) throw new WebDAVError('local_changed')
      let applied = false
      await getStore(STORE_NAMES.DATA).update(data => {
        if (!isCurrent(global.lx.appSetting, params.revision)) return data
        applied = true
        return { ...data, [DATA_KEYS.listUpdateInfo]: params.data }
      })
      if (!applied) throw new WebDAVError('local_changed')
      return
    }
    if (params.action === 'finish') {
      if (pending?.revision !== params.revision) throw new WebDAVError('local_changed')
      const keys = new Set(params.applied)
      const data = {
        ...pending.data,
        selection: params.selectionApplied ? {} : pending.data.selection,
        entries: pending.data.entries.filter(item => !keys.has(entryKey(item))),
      }
      await store.set(pendingKey, data.entries.length || Object.keys(data.selection).length ? { ...pending, data } : null)
      return
    }
    if (params.action !== 'upload' && params.action !== 'download') throw new WebDAVError('invalid_config')
    // A later download must not silently discard unfinished restores for this location.
    if (pending) throw new WebDAVError('local_changed')
    if (!settings['sync.webdav.enable']) throw new WebDAVError('disabled')
    const remote = await client.read()
    if (!isPlaylistPreferencesConnection(global.lx.appSetting, connection)) throw new WebDAVError('local_changed')
    if (params.action === 'upload') {
      const data = validated(params.data)
      if (!data.entries.length && !Object.keys(data.selection).length) throw new WebDAVError('empty_selection')
      if (remote.content != null) {
        const previous = validated(remote.content)
        if (!remote.etag || !/^"[^"]*"$/.test(remote.etag)) throw new WebDAVError('missing_validator')
        const entries = new Map(previous.entries.map(item => [entryKey(item), item]))
        const updated = new Set(params.explicitAutoUpdate)
        for (const item of data.entries) {
          const key = entryKey(item)
          const old = entries.get(key)
          if (!old) { entries.set(key, item); continue }
          if (old.writeback && item.writeback && old.writeback.ownerId !== item.writeback.ownerId) throw new WebDAVError('conflict')
          const writeback = item.writeback ?? old.writeback
          entries.set(key, {
            source: item.source,
            remoteId: item.remoteId,
            autoUpdate: updated.has(key) ? item.autoUpdate : old.autoUpdate,
            ...(writeback ? { writeback } : {}),
          })
        }
        data.selection = { ...previous.selection, ...data.selection }
        data.entries = [...entries.values()]
      }
      await client.write(JSON.stringify(validated(data)), remote)
      return
    }
    if (remote.content == null) throw new WebDAVError('missing_remote')
    const next = { revision: randomUUID(), data: validated(remote.content) }
    await store.set(pendingKey, next)
    return next
  } finally {
    // Only the operation that acquired busy above releases it.
    // eslint-disable-next-line require-atomic-updates
    busy = false
  }
}

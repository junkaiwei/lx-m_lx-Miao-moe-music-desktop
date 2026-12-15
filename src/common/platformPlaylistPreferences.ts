export const PLATFORM_PLAYLIST_PREFERENCES_FILE = 'platform_playlist_preferences.v1.json'

const sources = ['wy', 'tx', 'kg', 'kw', 'mg'] as const
export type PlatformPlaylistSource = typeof sources[number]
export type PlatformPlaylistSelection = Partial<Record<PlatformPlaylistSource, {
  mode: 'all' | 'include' | 'exclude'
  ids: string[]
}>>

export interface PlatformPlaylistPreference {
  source: PlatformPlaylistSource
  remoteId: string
  autoUpdate: boolean
  writeback?: { enabled: boolean, ownerId: string }
}

export interface PlatformPlaylistPreferences {
  type: 'lx-platform-playlist-preferences'
  version: 1
  selection: PlatformPlaylistSelection
  entries: PlatformPlaylistPreference[]
}
const idPattern = /^[a-zA-Z0-9_.-]{1,180}$/
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
const id = (value: unknown): value is string => typeof value === 'string' && idPattern.test(value)
const onlyKeys = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).every((key) => keys.includes(key))

export const parsePlatformPlaylistPreferences = (input: unknown): PlatformPlaylistPreferences => {
  const value: unknown = typeof input === 'string' ? JSON.parse(input) : input
  const invalid = () => new Error('平台歌单备份格式无效')
  if (!object(value) || !onlyKeys(value, ['type', 'version', 'selection', 'entries']) ||
    value.type !== 'lx-platform-playlist-preferences' || value.version !== 1 ||
    !object(value.selection) || !onlyKeys(value.selection, sources) ||
    !Array.isArray(value.entries) || value.entries.length > 10000) throw invalid()

  const selection: PlatformPlaylistSelection = {}
  for (const source of sources) {
    const entry = value.selection[source]
    if (entry === undefined) continue
    if (!object(entry) || !onlyKeys(entry, ['mode', 'ids']) || (entry.mode !== 'all' && entry.mode !== 'include' && entry.mode !== 'exclude') ||
      !Array.isArray(entry.ids) || entry.ids.length > 10000 || !entry.ids.every(id)) throw invalid()
    selection[source] = { mode: entry.mode, ids: [...new Set(entry.ids)] }
  }

  const entries: PlatformPlaylistPreference[] = []
  const seen = new Set<string>()
  for (const entry of value.entries) {
    if (!object(entry) || !onlyKeys(entry, ['source', 'remoteId', 'autoUpdate', 'writeback']) ||
      !sources.includes(entry.source as PlatformPlaylistSource) ||
      !id(entry.remoteId) || typeof entry.autoUpdate !== 'boolean') throw invalid()
    const source = entry.source as PlatformPlaylistSource
    const key = source + ':' + entry.remoteId
    if (seen.has(key)) throw invalid()
    seen.add(key)
    const item: PlatformPlaylistPreference = { source, remoteId: entry.remoteId, autoUpdate: entry.autoUpdate }
    if (entry.writeback !== undefined) {
      if (!object(entry.writeback) || !onlyKeys(entry.writeback, ['enabled', 'ownerId']) ||
        typeof entry.writeback.enabled !== 'boolean' || !id(entry.writeback.ownerId)) throw invalid()
      item.writeback = { enabled: entry.writeback.enabled, ownerId: entry.writeback.ownerId }
    }
    entries.push(item)
  }
  return { type: 'lx-platform-playlist-preferences', version: 1, selection, entries }
}

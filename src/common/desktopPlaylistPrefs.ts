import type { PlatformPlaylistPreferences } from './platformPlaylistPreferences'

export interface PendingPlaylistPreferences {
  revision: string
  data: PlatformPlaylistPreferences
}

export type PlaylistPreferencesAction =
  | { action: 'upload', data: PlatformPlaylistPreferences, explicitAutoUpdate: string[] }
  | { action: 'download' | 'pending' }
  | { action: 'finish', revision: string, selectionApplied: boolean, applied: string[] }
  | { action: 'saveAutoUpdate', revision: string, data: LX.List.ListUpdateInfo }
  | { action: 'saveSelection', revision: string, previous: string, selection: string }

const connectionKeys = ['sync.webdav.enable', 'sync.webdav.url', 'sync.webdav.username', 'sync.webdav.password', 'sync.webdav.playlistsDirectory'] as const

export const capturePlaylistPreferencesConnection = (settings: LX.AppSetting) =>
  connectionKeys.map(key => settings[key])

export const isPlaylistPreferencesConnection = (settings: LX.AppSetting, snapshot: ReturnType<typeof capturePlaylistPreferencesConnection>) =>
  connectionKeys.every((key, index) => settings[key] === snapshot[index])

import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { ipcMain } from 'electron'
import { assertIpcRequest } from '@main/utils/ipcPolicy'
import { errorForTransport } from '@common/utils/errorMessage'
import { BACKUP_COMPAT_KINDS, BACKUP_IPC, BACKUP_SECTIONS, BackupError, backupSectionCounts, backupSourceSections, buildCompatExport, mergeBackupSettings, preferenceFile, validateBackupData, type BackupCompatKind, type BackupData, type BackupPreview, type BackupSection, type BackupSourceSection } from '@common/backup'
import { LIST_IDS, STORE_NAMES } from '@common/constants'
import { readFileLimited, saveLxConfigFile } from '@common/utils/nodejs'
import getStore, { withStoreExclusive, protectStoreRecovery } from '@main/utils/store'
import { mergeSetting } from '@main/utils'
import { serializePublicConfig, writeProtectedConfig } from '@main/utils/credentials'
import { getPluginManager, notifyPluginBackupRestored } from './optionalPlugins'
import { getWebContents } from './winMain/main'
import type { BackupFile } from '@main/worker/dbService/backup'
import type { MusicFreeRecord } from '@common/musicFree'
import { COOKIE_PLATFORMS, normalizeCookies, normalizeMusicFreeRecords, normalizeUserApis, type CookieValues } from '@common/portableData'
import { getUserApisForSync, replaceUserApisForSync } from './userApi/utils'
import { listMusicFreeRecordsForSync, replaceMusicFreeRecordsForSync } from './musicFree'

const handle = (name: string, listener: (event: Electron.IpcMainInvokeEvent, params: any) => unknown) => {
  ipcMain.handle(name, async(event, params) => {
    try { return await listener(event, params) } catch (error) { throw errorForTransport(error) }
  })
}

const preferences = async() => {
  const directory = path.join(global.lxDataPath, 'plugins/preferences')
  const files = await fs.readdir(directory, { withFileTypes: true }).catch(error => { if (error.code === 'ENOENT') return []; throw error })
  const result: Record<string, Record<string, unknown>> = {}
  for (const file of files) {
    if (!file.name.endsWith('.json')) continue
    if (!file.isFile() || !preferenceFile(file.name) || Object.keys(result).length >= 500) throw new BackupError('invalid', 'preferences')
    result[file.name] = JSON.parse((await readFileLimited(path.join(directory, file.name), 1024 * 1024)).toString('utf8'))
  }
  return result
}

const readCookieValues = (setting: Partial<LX.AppSetting>): CookieValues =>
  Object.fromEntries(COOKIE_PLATFORMS.map(platform => [platform, setting[`cookie.${platform}`] ?? ''])) as CookieValues

// Source writes own their locks and return compensation for the actual records replaced.
const replaceSource = async(section: BackupSourceSection, value: BackupData[BackupSourceSection]) => {
  return section === 'userApi'
    ? replaceUserApisForSync(value as LX.UserApi.UserApiInfoFull[])
    : replaceMusicFreeRecordsForSync(value as MusicFreeRecord[])
}
type AppliedSource = Awaited<ReturnType<typeof replaceSource>> & { section: BackupSourceSection }
const rollbackSources = async(sources: AppliedSource[]) => {
  let failed = false
  for (const source of sources) {
    try { await source.rollback() } catch { failed = true }
  }
  return failed
}
const rollbackFailed = (error: unknown): never => {
  protectStoreRecovery(error instanceof Error ? error : new Error(String(error)))
  throw new BackupError('rollback_failed')
}
const notify = (action: () => void) => {
  try { action() } catch (error) { console.error('Backup committed notification failed', errorForTransport(error)) }
}

export default () => {
  let preview: { token: string, sender: number, time: number, data: BackupData } | null = null
  let previewTimer: NodeJS.Timeout | undefined
  let previewOwner: Electron.WebContents | undefined
  const clearPreview = () => {
    clearTimeout(previewTimer)
    previewOwner?.removeListener('destroyed', clearPreview)
    previewOwner = undefined
    preview = null
  }
  let busy = false
  const authorize = (event: Electron.IpcMainInvokeEvent) => {
    if (event.sender !== getWebContents() || event.senderFrame !== event.sender.mainFrame) throw new BackupError('window')
  }
  const exclusive = async<T>(action: () => Promise<T>) => {
    if (busy) throw new BackupError('busy')
    busy = true
    try { return await action() } finally {
      // eslint-disable-next-line require-atomic-updates -- This operation exclusively owns the busy flag.
      busy = false
    }
  }
  handle(BACKUP_IPC.preview, async(event, filename: string): Promise<BackupPreview> => {
    assertIpcRequest(event, BACKUP_IPC.preview, filename)
    authorize(event)
    return exclusive(async() => {
      clearPreview()
      if (typeof filename !== 'string' || filename.length > 8192) throw new BackupError('invalid')
      const { data, createdAt } = await global.lx.worker.dbService.backupPreviewFile(filename)
      if (event.sender.isDestroyed()) throw new BackupError('window')
      const token = randomUUID()
      preview = { token, sender: event.sender.id, time: Date.now(), data }
      previewOwner = event.sender
      previewOwner.once('destroyed', clearPreview)
      previewTimer = setTimeout(clearPreview, 15 * 60_000)
      previewTimer.unref()
      const counts = backupSectionCounts(data)
      return { token, filename: path.basename(filename), createdAt, counts, playlists: (data.playlists ?? []).map(list => ({ id: list.id, name: list.name, count: list.list.length })) }
    })
  })
  handle(BACKUP_IPC.discard, (event, token: string) => { assertIpcRequest(event, BACKUP_IPC.discard, token); authorize(event); if (preview?.token === token) clearPreview() })
  const isCompatKind = (kind: unknown): kind is BackupCompatKind => typeof kind === 'string' && BACKUP_COMPAT_KINDS.includes(kind as BackupCompatKind)
  handle(BACKUP_IPC.export, async(event, params: { path: string, kind: 'all' | 'settings' | 'playlists' | BackupCompatKind }) => {
    assertIpcRequest(event, BACKUP_IPC.export, params)
    authorize(event)
    return exclusive(async() => {
      if (!params || typeof params.path !== 'string' || params.path.length > 8192 || !(params.kind === 'all' || params.kind === 'settings' || params.kind === 'playlists' || isCompatKind(params.kind))) throw new BackupError('invalid')
      // Original LX Music 2.12.6 formats: save the raw v2 structure without
      // v3 validation, which rejects `allData_v2` and `setting_v2` by design.
      if (isCompatKind(params.kind)) {
        const playlists = (await global.lx.worker.dbService.backupRead()).playlists ?? []
        const settings = getStore(STORE_NAMES.APP_SETTINGS).get<LX.AppSetting>('setting') ?? { ...global.lx.appSetting }
        return saveLxConfigFile(params.path, buildCompatExport(params.kind, { playlists, settings }))
      }
      const data = await withStoreExclusive(async() => getPluginManager().withBackupRegistry(async registry => {
        const data: BackupData = params.kind === 'settings' ? {} : await global.lx.worker.dbService.backupRead()
        const settings = getStore(STORE_NAMES.APP_SETTINGS).get<LX.AppSetting>('setting') ?? { ...global.lx.appSetting }
        if (params.kind !== 'playlists') data.settings = settings
        if (params.kind === 'all') {
          data.plugins = {
            enabled: Object.fromEntries(Object.entries(registry).filter(([, entry]) => !!entry).map(([id, entry]) => [id, entry!.enabled !== false])),
            preferences: await preferences(),
            soundEffect: getStore(STORE_NAMES.SOUND_EFFECT).snapshot(),
          }
          // Account cookies and complete source records (including plaintext
          // scripts and MusicFree variables) are only part of "all data".
          // Settings-only and the compatible v2 exports stay settings-only.
          data.cookies = readCookieValues(settings)
          data.userApi = await getUserApisForSync()
          data.musicfree = await listMusicFreeRecordsForSync()
        } else { delete data.downloads; delete data.lyrics; delete data.library }
        return validateBackupData(JSON.parse(JSON.stringify(data)))
      }))
      const output = params.kind === 'all' ? { type: 'allData_v3', version: 3, createdAt: Date.now(), data }
        : { type: params.kind === 'settings' ? 'setting_v2' : 'playList_v2', data: params.kind === 'settings' ? data.settings : data.playlists }
      return saveLxConfigFile(params.path, output)
    })
  })
  handle(BACKUP_IPC.restore, async(event, request: { token: string, sections: BackupSection[], playlistIds?: string[] }) => {
    assertIpcRequest(event, BACKUP_IPC.restore, request)
    authorize(event)
    return exclusive(async() => {
      if (!preview || preview.sender !== event.sender.id || request?.token !== preview.token || Date.now() - preview.time > 15 * 60_000) throw new BackupError('expired')
      if (!Array.isArray(request.sections) || !request.sections.length || new Set(request.sections).size !== request.sections.length || request.sections.some(section => !BACKUP_SECTIONS.includes(section) || preview!.data[section] === undefined)) throw new BackupError('selection')
      const selected = Object.fromEntries(request.sections.map(section => [section, preview!.data[section]])) as BackupData
      if (selected.playlists && request.playlistIds) {
        if (!Array.isArray(request.playlistIds) || !request.playlistIds.length || request.playlistIds.some(id => !selected.playlists!.some(list => list.id === id))) throw new BackupError('selection')
        selected.playlists = selected.playlists.filter(list => request.playlistIds!.includes(list.id))
      }
      const data = validateBackupData(JSON.parse(JSON.stringify(selected)))
      // Final canonical validation with the same main-side helpers WebDAV sync
      // uses, before anything is changed. Preview and validateBackupData already
      // applied the shared common validators; this keeps the write path explicit.
      if (data.cookies !== undefined) data.cookies = normalizeCookies(data.cookies)
      if (data.userApi !== undefined) data.userApi = normalizeUserApis(data.userApi)
      if (data.musicfree !== undefined) data.musicfree = normalizeMusicFreeRecords(data.musicfree)

      // 1) Source replacement and compensation must run outside the config/DB lock.
      const appliedSources: AppliedSource[] = []
      try {
        for (const section of backupSourceSections(data)) {
          appliedSources.push({ section, ...await replaceSource(section, data[section]) })
        }
      } catch (error) {
        if (await rollbackSources(appliedSources)) rollbackFailed(error)
        throw error
      }

      let configTouched = false
      let previousConfig: Record<string, any> | undefined
      let settingChange: ReturnType<typeof mergeSetting> | undefined
      let nextConfig: Record<string, any> | undefined
      let configRollbackError: unknown
      let workerRollbackError: unknown
      let committed = false
      let restored: BackupData
      try {
        // 2) Serialize config/DB commits with every other store writer.
        restored = await withStoreExclusive(async() => getPluginManager().withBackupRegistry(async registry => {
          const files: BackupFile[] = []
          const config = getStore(STORE_NAMES.APP_SETTINGS)
          const sound = getStore(STORE_NAMES.SOUND_EFFECT)
          try {
            // Read-only re-check after taking the lock: any change since the
            // replacement is a conflict. Abort instead of overwriting it.
            for (const source of appliedSources) {
              if (!source.isCurrent()) throw new BackupError('changed', source.section)
            }
            // Read the setting only after the lock: an unrelated concurrent
            // edit made before it must survive our merge.
            previousConfig = config.snapshot()
            const base = config.get<LX.AppSetting>('setting') ?? global.lx.appSetting
            // Cookies override cookie.* keys in the merged settings; both are
            // applied together so a settings+cookies restore is one commit.
            const targetSetting = mergeBackupSettings(data.settings, data.cookies)
            settingChange = targetSetting ? mergeSetting(base, { ...targetSetting, 'common.isAgreePact': false }) : undefined
            if (settingChange) settingChange.setting.version = global.lx.appSetting.version
            nextConfig = settingChange ? { ...previousConfig, setting: settingChange.setting, version: settingChange.setting.version } : undefined
            // Account cookies are credential-vault settings and can only be
            // written by the main process. A restore containing cookies commits
            // config_v2.json here instead of handing it to the worker.
            if (nextConfig && data.cookies !== undefined) {
              configTouched = true
              await writeProtectedConfig(config.filePath, nextConfig)
            } else if (nextConfig) {
              files.push({ name: 'config_v2.json', data: serializePublicConfig(nextConfig) })
            }
            if (data.plugins) {
              files.push({ name: 'sound_effect.json', data: JSON.stringify(data.plugins.soundEffect) })
              for (const [name, value] of Object.entries(data.plugins.preferences)) files.push({ name: 'plugins/preferences/' + name, data: JSON.stringify(value) })
              for (const [id, enabled] of Object.entries(data.plugins.enabled)) if (registry[id]) registry[id].enabled = enabled
              files.push({ name: 'plugins/installed.json', data: JSON.stringify(registry) })
            }
            try {
              restored = await global.lx.worker.dbService.backupRestore(global.lxDataPath, data, files)
              protectStoreRecovery(null)
            } catch (error) {
              // Do not block the stores yet: source records still need a chance
              // to be compensated outside this lock.
              if (String(error).includes('backup:rollback_failed')) workerRollbackError = error
              throw error
            }
            if (nextConfig && settingChange) {
              config.acceptCommitted(nextConfig)
              configTouched = false
            }
            if (data.plugins) sound.acceptCommitted(data.plugins.soundEffect)
            committed = true
            return restored
          } catch (error) {
            // Still inside the store lock: put the protected config back before
            // releasing it. Memory was never switched to `nextConfig`.
            if (!committed && configTouched) {
              configTouched = false
              try { await writeProtectedConfig(config.filePath, previousConfig!) } catch (rollbackError) { configRollbackError = rollbackError }
            }
            throw error
          }
        }))
      } catch (error) {
        // Worker/config did not commit (or the worker rolled itself back).
        // Restore the source records, but never overwrite a newer concurrent edit.
        if (committed) throw error
        const failed = await rollbackSources(appliedSources)
        // A protected-config or worker rollback failure is fatal, but sources
        // are still compensated first. Only then are further store writes blocked.
        if (configRollbackError || workerRollbackError) rollbackFailed(configRollbackError ?? workerRollbackError)
        if (failed) rollbackFailed(error)
        throw error
      }

      // 3) Notify renderers only after every selected section has committed.
      const committedChange = settingChange
      if (committedChange) notify(() => { global.lx.event_app.config_committed(committedChange.setting, committedChange.updatedSettingKeys, committedChange.updatedSetting) })
      if (data.playlists) {
        const lists = restored.playlists!
        try {
          global.lx.event_list.list_data_restored({
            defaultList: lists.find(list => list.id === LIST_IDS.DEFAULT)!.list,
            loveList: lists.find(list => list.id === LIST_IDS.LOVE)!.list,
            tempList: lists.find(list => list.id === LIST_IDS.TEMP)!.list,
            userList: lists.filter(list => ![LIST_IDS.DEFAULT, LIST_IDS.LOVE, LIST_IDS.TEMP].some(id => id === list.id)),
          })
        } catch (error) { console.error('Backup list notification failed', error) }
      }
      clearPreview()
      if (data.plugins) await notifyPluginBackupRestored().catch(error => { console.error('Plugin backup notification failed', error) })
      return { sections: request.sections, restart: !!data.plugins }
    })
  })
}

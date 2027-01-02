import { getUserApis, importApi as handleImportApi, removeApi as handleRemoveApi, setAllowShowUpdateAlert as saveAllowShowUpdateAlert, setSourceUrl as saveSourceUrl, replaceSyncedApis, type SyncSourceSnapshot } from './utils'
import { setApi, unloadAll, setAllowShowUpdateAlert as setRendererEventAllowShowUpdateAlert, init } from './rendererEvent/rendererEvent'
import type { UpdateTarget } from '@common/userApiUpdates'

export const getApiList = getUserApis

export const importApi = async(script: string, target?: UpdateTarget, sourceUrl?: string): Promise<LX.UserApi.ImportUserApi> => {
  const apiInfo = await handleImportApi(script, target, sourceUrl)
  if (target) await setApi('sync', [apiInfo.id])
  return { apiInfo, apiList: getUserApis() }
}
export const removeApi = async(ids: string[]): Promise<LX.UserApi.UserApiInfo[]> => {
  const removed = getUserApis().filter(api => ids.includes(api.id)).map(api => api.name).join('、')
  await handleRemoveApi(ids)
  await setApi('sync', ids, removed)
  return getUserApis()
}

export const applySyncedSources = async(
  before: SyncSourceSnapshot,
  next: Parameters<typeof replaceSyncedApis>[1],
  isCurrent: () => boolean,
) => {
  const list = await replaceSyncedApis(before, next, isCurrent)
  const ids = new Set(list.map(api => api.id))
  const removed = before.data.list.filter(api => !ids.has(api.id))
  const changed = before.data.list.filter(api => !ids.has(api.id) || before.data.scripts[api.id] !== next.scripts[api.id]).map(api => api.id)
  if (changed.length) await setApi('sync', changed, removed.map(api => api.name).join('、'))
  else {
    const { sendEvent } = await import('@main/modules/winMain/main')
    const { WIN_MAIN_RENDERER_EVENT_NAME } = await import('@common/ipcNames')
    sendEvent(WIN_MAIN_RENDERER_EVENT_NAME.user_api_list_synced, { list })
  }
}

export const setAllowShowUpdateAlert = async(id: string, enable: boolean) => {
  await saveAllowShowUpdateAlert(id, enable)
  setRendererEventAllowShowUpdateAlert(id, enable)
}


export const setSourceUrl = async(id: string, url: string) => saveSourceUrl(id, url)

// WebDAV sync helpers. Kept on the module entry as well as in ./utils so main
// process callers can import them from either place.
export { getUserApisForSync, replaceUserApisForSync, setUserApisReplacedListener } from './utils'

export * from './rendererEvent/rendererEvent'

export default () => {
  init()

  global.lx.event_app.on('main_window_close', unloadAll)
}

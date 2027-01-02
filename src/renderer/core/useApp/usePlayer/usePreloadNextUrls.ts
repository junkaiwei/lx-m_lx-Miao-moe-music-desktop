import { onBeforeUnmount, watch } from '@common/utils/vueTools'
import { onTimeupdate, getCurrentTime } from '@renderer/plugins/player'
import { playMusicInfo, playInfo } from '@renderer/store/player/state'
import { getList } from '@renderer/store/player/action'
import { appSetting } from '@renderer/store/setting'
import { playbackSession } from '@renderer/core/player/playbackSession'
import { getMusicUrl } from '@renderer/core/music'
import { activeApi, isPlaybackSourceEnabled, platforms } from '@common/sourceRoutes'
import { getPreloadNextCandidates } from '@renderer/core/player/preloadNextCandidates'

const MIN_COUNT = 1
const MAX_COUNT = 5
const MIN_DELAY = 1
const MAX_DELAY = 120

const getPreloadSettings = () => ({
  enabled: appSetting['player.preloadNext'],
  count: Math.min(MAX_COUNT, Math.max(MIN_COUNT, Math.trunc(Number(appSetting['player.preloadNextCount']) || 2))),
  delay: Math.min(MAX_DELAY, Math.max(MIN_DELAY, Number(appSetting['player.preloadNextDelay']) || 10)),
})

/**
 * Prefetch URLs for the next songs in the playback queue only after the
 * current track has been playing normally for the configured delay. Only
 * URLs are resolved (not audio files); getMusicUrl stores them in the normal
 * URL cache so the next track's playback can reuse them immediately.
 */
export default () => {
  let elapsed = 0
  let lastTime: number | null = null
  let triggered = false
  const pending = new Map<AbortController, string>()

  const abortPrefetch = () => {
    for (const controller of pending.keys()) controller.abort()
    pending.clear()
  }
  const resetTrack = () => {
    abortPrefetch()
    elapsed = 0
    lastTime = null
    triggered = false
  }
  const startPrefetch = () => {
    const { enabled, count } = getPreloadSettings()
    if (!enabled) return
    const current = playMusicInfo.musicInfo
    const listId = playInfo.playerListId
    if (!current?.id || !listId) return
    const list = getList(listId)
    if (!list.length) return
    const candidates = getPreloadNextCandidates({
      list,
      currentId: current.id,
      currentIndex: playInfo.playerPlayIndex,
      count,
      wrap: appSetting['player.togglePlayMethod'] === 'listLoop',
    })
    if (!candidates.length) return
    abortPrefetch()
    for (const musicInfo of candidates) {
      if (!isPlaybackSourceEnabled(appSetting, musicInfo.source)) continue
      const controller = new AbortController()
      pending.set(controller, musicInfo.source)
      void getMusicUrl({
        musicInfo,
        isRefresh: false,
        allowToggleSource: false,
        signal: controller.signal,
      }).catch(error => {
        if (controller.signal.aborted) return
        console.log('[preload next urls] failed:', musicInfo.name, error instanceof Error ? error.message : error)
      }).finally(() => { pending.delete(controller) })
    }
  }

  const unsubscribe = playbackSession.subscribe(reason => {
    switch (reason) {
      case 'track':
      case 'navigation':
      case 'stop':
        resetTrack()
        break
      case 'pause':
      case 'timed-stop':
      case 'queue':
        // A pause keeps the accumulated play time; a queue edit keeps the
        // current track too. Both cancel in-flight prefetches and allow the
        // next timeupdate to trigger again for the new state.
        abortPrefetch()
        triggered = false
        break
    }
  })
  const handleMusicToggled = () => { resetTrack() }
  window.app_event.on('musicToggled', handleMusicToggled)

  const rOnTimeupdate = onTimeupdate(() => {
    const { enabled, delay } = getPreloadSettings()
    if (!enabled || !playMusicInfo.musicInfo || !playbackSession.canAdvance()) return
    const time = getCurrentTime()
    if (lastTime == null) {
      lastTime = time
      return
    }
    const delta = time - lastTime
    lastTime = time
    // Ignore seeks and gaps (e.g. sleep/resume): only normal small progress
    // steps count toward "played normally for N seconds".
    if (delta > 0 && delta <= 2) elapsed += delta
    if (!triggered && elapsed >= delay) {
      triggered = true
      startPrefetch()
    }
  })

  watch(() => [
    appSetting['player.preloadNext'],
    appSetting['player.preloadNextCount'],
    appSetting['player.preloadNextDelay'],
  ], () => {
    abortPrefetch()
    triggered = false
    if (!appSetting['player.preloadNext']) {
      elapsed = 0
      lastTime = null
    }
  })
  watch(() => platforms.map(source => activeApi(appSetting, source)), (routes, previous) => {
    for (const [controller, source] of pending) {
      if (!platforms.some((platform, index) => platform === source && routes[index] !== previous[index])) continue
      controller.abort()
      pending.delete(controller)
    }
  }, { flush: 'sync' })
  watch(() => appSetting['player.togglePlayMethod'], () => {
    abortPrefetch()
    triggered = false
  })

  onBeforeUnmount(() => {
    unsubscribe()
    rOnTimeupdate()
    window.app_event.off('musicToggled', handleMusicToggled)
    resetTrack()
  })
}

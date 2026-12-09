/**
 * 服务层：索引生命周期 + 四个操作。
 *
 * 冷启动构建索引；有缓存时先加载缓存立即就绪，再在后台按 mtime/size 做增量刷新。
 * 查询侧永远 await `ready`，因此握手不会被大工程的首次索引拖住。
 */

import { buildIndex, buildMaps } from './index/build.mjs'
import { loadIndex, saveIndex } from './index/store.mjs'
import { buildExternal, buildExternalMaps } from './external/build.mjs'
import { ContextStore } from './resolve/context.mjs'
import { symbolAt } from './resolve/symbol.mjs'
import { resolveDefinition, resolveImplementation, resolveReferences } from './resolve/resolve.mjs'
import { hoverAt } from './resolve/hover.mjs'
import { logError, logInfo, logWarn, msOf } from './log.mjs'

/**
 * 把文件记录 + 外部记录组装成查询用的索引对象。
 */
function makeIndex({ rootPath, rootUri, config, files, externalFiles, stats }) {
  const maps = buildMaps(files)
  const external = buildExternalMaps(externalFiles)
  return {
    rootPath,
    rootUri,
    config,
    files,
    externalFiles,
    maps,
    stats,
    ...external,
    /** 外部类型查找：Composer 闭包里按 FQN 命中。 */
    externalType(fqn) {
      return external.externalByFqn.get(String(fqn ?? '').toLowerCase())
    },
  }
}

/**
 * @param {{ rootPath: string, rootUri: string, indexDir: string, config: object, documents: object }} options
 */
export function createService({ rootPath, rootUri, indexDir, config, documents }) {
  const contexts = new ContextStore({ rootPath, maxFileBytes: config.maxFileBytes })
  let index
  let refreshing
  let lastRefreshAt = 0
  let disposed = false

  /** 落盘；失败不影响查询。 */
  async function persist(current, reason) {
    if (current === undefined || indexDir === '') return
    try {
      const bytes = await saveIndex(indexDir, current)
      logInfo(`saved index (${reason}) ${bytes} bytes → ${indexDir}`)
    } catch (error) {
      logWarn(`cannot save index: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** 全量/增量构建（含外部闭包）。 */
  async function rebuild({ previousFiles = {}, previousExternal = [] }) {
    const started = performance.now()
    const built = await buildIndex({ rootPath, rootUri, config, previous: previousFiles })
    const external = await buildExternal({
      rootPath,
      config,
      files: built.files,
      previousFiles: previousExternal,
    })
    const next = makeIndex({
      rootPath,
      rootUri,
      config,
      files: built.files,
      externalFiles: external.externalFiles,
      stats: { ...built.stats, ...external.stats, cached: false },
    })
    logInfo(`index ready in ${msOf(started)}: ${Object.keys(built.files).length} files, ${external.stats.externalClasses} external classes`)
    return next
  }

  /** 后台增量刷新：mtime/size 没变的文件不重新解析。 */
  async function refresh() {
    if (disposed || index === undefined) return
    if (refreshing !== undefined) return refreshing
    refreshing = (async () => {
      try {
        const next = await rebuild({
          previousFiles: index.files,
          previousExternal: index.externalFiles ?? [],
        })
        if (disposed) return
        index = next
        await persist(next, 'refresh')
      } catch (error) {
        logError('index refresh failed', error)
      } finally {
        refreshing = undefined
      }
    })()
    return refreshing
  }

  /** 查询前的轻量刷新：按 `refreshIntervalMs` 节流，不阻塞本次查询。 */
  function maybeRefresh() {
    if (rootPath === '' || indexDir === '') return
    const now = Date.now()
    if (now - lastRefreshAt < config.refreshIntervalMs) return
    lastRefreshAt = now
    void refresh()
  }

  async function warmUp() {
    if (rootPath === '' || indexDir === '') {
      logInfo('no workspace root; navigation is empty')
      return
    }
    const cached = await loadIndex(indexDir, rootUri)
    if (cached !== undefined) {
      index = makeIndex({
        rootPath,
        rootUri,
        config,
        files: cached.files,
        externalFiles: cached.externalFiles,
        stats: {
          fileCount: Object.keys(cached.files).length,
          externalClasses: cached.externalFiles.length,
          cached: true,
        },
      })
      logInfo(`loaded index: ${Object.keys(cached.files).length} PHP files, ${cached.externalFiles.length} external files from ${indexDir}`)
      // 缓存可能过期：后台核对 mtime，不阻塞握手。
      lastRefreshAt = Date.now()
      void refresh()
      return
    }
    index = await rebuild({ previousFiles: {}, previousExternal: [] })
    lastRefreshAt = Date.now()
    await persist(index, 'initial')
  }

  async function contextFor(uri, text) {
    if (rootPath === '' || uri === undefined || uri === null) return undefined
    return contexts.getByUri(uri, text, documents)
  }

  async function locate(uri, position) {
    const context = await contextFor(uri)
    if (context === undefined) return { context: undefined, symbol: undefined }
    return { context, symbol: symbolAt(context, position) }
  }

  async function definition(params) {
    maybeRefresh()
    if (index === undefined) return null
    const started = performance.now()
    const { context, symbol } = await locate(params?.textDocument?.uri, params?.position)
    if (context === undefined || symbol === undefined) return null
    const locations = resolveDefinition(index, context, symbol, params.position)
    logInfo(`definition ${symbol.kind}:${symbol.name} → ${locations.length} in ${msOf(started)}`)
    return locations.length === 0 ? null : locations
  }

  async function hover(params) {
    maybeRefresh()
    if (index === undefined) return null
    const { context, symbol } = await locate(params?.textDocument?.uri, params?.position)
    if (context === undefined || symbol === undefined) return null
    return hoverAt(index, context, symbol, params.position) ?? null
  }

  async function references(params) {
    maybeRefresh()
    if (index === undefined) return null
    const started = performance.now()
    const { context, symbol } = await locate(params?.textDocument?.uri, params?.position)
    if (context === undefined || symbol === undefined) return null
    const locations = await resolveReferences(index, context, symbol, params.position, contexts, {
      timeoutMs: config.timeoutMs,
      maxResults: config.maxResults,
    })
    logInfo(`references ${symbol.kind}:${symbol.name} → ${locations.length} in ${msOf(started)}`)
    return locations.length === 0 ? null : locations
  }

  async function implementation(params) {
    maybeRefresh()
    if (index === undefined) return null
    const started = performance.now()
    const { context, symbol } = await locate(params?.textDocument?.uri, params?.position)
    if (context === undefined || symbol === undefined) return null
    const locations = resolveImplementation(index, context, symbol, params.position)
    logInfo(`implementation ${symbol.kind}:${symbol.name} → ${locations.length} in ${msOf(started)}`)
    return locations.length === 0 ? null : locations
  }

  function dispose() {
    disposed = true
    contexts.dispose()
  }

  return {
    warmUp,
    definition,
    hover,
    references,
    implementation,
    refreshNow: refresh,
    dispose,
    get index() {
      return index
    },
  }
}

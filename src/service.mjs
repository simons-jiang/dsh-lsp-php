/**
 * 服务层：索引生命周期 + 四个操作。
 *
 * 冷启动构建索引；有缓存时先加载缓存立即就绪，每次语义查询前按 mtime/size
 * 增量对齐磁盘。查询侧永远 await `ready`，因此握手不会被大工程的首次索引拖住。
 */

import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { buildIndex, buildMaps } from './index/build.mjs'
import { loadIndex, saveIndex } from './index/store.mjs'
import { buildExternal, buildExternalMaps } from './external/build.mjs'
import { ContextStore } from './resolve/context.mjs'
import { symbolAt } from './resolve/symbol.mjs'
import { resolveDefinition, resolveImplementation, resolveReferences } from './resolve/resolve.mjs'
import { hoverAt } from './resolve/hover.mjs'
import { documentSymbols } from './symbols.mjs'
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

  /**
   * 查询前与磁盘对齐：mtime/size 没变的文件不重新解析；工作区文件或
   * Composer 外部闭包有变化时才重建查询映射并落盘。并发查询共享一次刷新。
   */
  async function refresh() {
    if (disposed || index === undefined) return false
    if (refreshing !== undefined) return refreshing
    refreshing = (async () => {
      try {
        const started = performance.now()
        const built = await buildIndex({ rootPath, rootUri, config, previous: index.files })
        const external = await buildExternal({
          rootPath,
          config,
          files: built.files,
          previousFiles: index.externalFiles ?? [],
        })
        if (disposed) return false
        if (built.changed !== true && external.changed !== true) return false
        const next = makeIndex({
          rootPath,
          rootUri,
          config,
          files: built.files,
          externalFiles: external.externalFiles,
          stats: { ...built.stats, ...external.stats, cached: false },
        })
        index = next
        logInfo(`index refreshed in ${msOf(started)}: ${Object.keys(built.files).length} files, ${external.stats.externalClasses} external classes`)
        await persist(next, 'refresh')
        return true
      } catch (error) {
        logError('index refresh failed', error)
        return false
      } finally {
        refreshing = undefined
      }
    })()
    return refreshing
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
      // 缓存可能过期：先在后台核对 mtime；首个查询还会 await 同一刷新。
      void refresh()
      return
    }
    index = await rebuild({ previousFiles: {}, previousExternal: [] })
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
    await refresh()
    if (index === undefined) return null
    const started = performance.now()
    const { context, symbol } = await locate(params?.textDocument?.uri, params?.position)
    if (context === undefined || symbol === undefined) return null
    const locations = resolveDefinition(index, context, symbol, params.position)
    logInfo(`definition ${symbol.kind}:${symbol.name} → ${locations.length} in ${msOf(started)}`)
    return locations.length === 0 ? null : locations
  }

  async function hover(params) {
    await refresh()
    if (index === undefined) return null
    const { context, symbol } = await locate(params?.textDocument?.uri, params?.position)
    if (context === undefined || symbol === undefined) return null
    return hoverAt(index, context, symbol, params.position) ?? null
  }

  async function references(params) {
    await refresh()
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
    await refresh()
    if (index === undefined) return null
    const started = performance.now()
    const { context, symbol } = await locate(params?.textDocument?.uri, params?.position)
    if (context === undefined || symbol === undefined) return null
    const locations = resolveImplementation(index, context, symbol, params.position)
    logInfo(`implementation ${symbol.kind}:${symbol.name} → ${locations.length} in ${msOf(started)}`)
    return locations.length === 0 ? null : locations
  }

  /**
   * 文件大纲（`textDocument/documentSymbol`）。
   *
   * 只解析这一个文件，不碰工作区索引；seam 的查询都是临时打开，
   * 所以优先用内存里的文档，没有打开过才读盘。
   */
  async function documentSymbol(params) {
    const uri = params?.textDocument?.uri
    if (typeof uri !== 'string' || uri === '') return null
    let text = documents.get(uri)?.getText()
    if (text === undefined) {
      try {
        text = await readFile(fileURLToPath(uri), 'utf8')
      } catch {
        return null
      }
    }
    return documentSymbols(text)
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
    documentSymbol,
    refreshNow: refresh,
    dispose,
    get index() {
      return index
    },
  }
}

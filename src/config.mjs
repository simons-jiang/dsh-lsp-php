/**
 * `initializationOptions`、工作区根与索引目录。
 *
 * 所有生成物都必须落在工作区之外：默认根是 `${DSH_HOME:-~/.dsh}/lsp-data/dsh-lsp-php`，
 * 每个工作区再按根 URI 的 sha1 前缀隔离。配置指向工作区内时回退到默认根并告警，
 * 这是「不要把索引写进源码」的硬保证。
 */

import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { logWarn } from './log.mjs'

/**
 * 任何深度都跳过的目录名。
 *
 * `vendor` 是 Composer 依赖：不建进工作区索引（体积与耗时都是数量级差），
 * 需要时按 `composer.json` 的 autoload 规则按需解析（见 `src/external/composer.mjs`）。
 * `storage` / `cache` / `runtime` 是框架的运行时产物，里面没有要导航的源码。
 */
export const DEFAULT_EXCLUDES = [
  '.git',
  '.idea',
  '.vscode',
  '.history',
  '.phpunit.cache',
  '.php-cs-fixer.cache',
  '.phpstan.cache',
  '.psalm',
  'node_modules',
  'vendor',
  'storage',
  'cache',
  'runtime',
  'tmp',
  'temp',
  'build',
  'dist',
  'out',
  'coverage',
]

/** 默认索引的源文件扩展名。 */
export const DEFAULT_EXTENSIONS = ['.php', '.phtml']

/** DSH 的 home；测试实例通过 `DSH_HOME` 隔离。 */
export function dshHome() {
  const configured = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : ''
  return configured === '' ? join(homedir(), '.dsh') : configured
}

/** 默认索引根，不含工作区 id。 */
export function defaultIndexRoot() {
  return join(dshHome(), 'lsp-data', 'dsh-lsp-php')
}

/** 把一个值收成有限正整数，非法时回退。 */
function positiveInt(value, fallback, min, max) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  const integer = Math.floor(number)
  if (integer < min || integer > max) return fallback
  return integer
}

/** 扩展名归一化：小写、补 `.`、去空。 */
function normalizeExtension(value) {
  if (typeof value !== 'string') return ''
  const text = value.trim().toLowerCase()
  if (text === '') return ''
  return text.startsWith('.') ? text : `.${text}`
}

/**
 * 解析 `initializationOptions`，任何非法值都回退而不是抛错。
 *
 * @param {unknown} raw - LSP initialize 的 initializationOptions。
 * @returns 归一化后的配置。
 */
export function normalizeOptions(raw) {
  const options = raw !== null && typeof raw === 'object' ? raw : {}
  const configuredIndexDir = typeof options.indexDir === 'string' ? options.indexDir.trim() : ''
  const indexDir = configuredIndexDir !== '' && isAbsolute(configuredIndexDir)
    ? resolve(configuredIndexDir)
    : defaultIndexRoot()
  if (configuredIndexDir !== '' && !isAbsolute(configuredIndexDir)) {
    logWarn(`indexDir must be absolute, using ${indexDir}`)
  }
  const extraExcludes = Array.isArray(options.excludes)
    ? options.excludes.filter((name) => typeof name === 'string' && name.trim() !== '').map((name) => name.trim())
    : []
  const configuredExtensions = Array.isArray(options.extensions)
    ? options.extensions.map(normalizeExtension).filter((extension) => extension !== '')
    : []
  return {
    indexDir,
    /** 额外跳过的目录名；与默认表合并。 */
    excludes: new Set([...DEFAULT_EXCLUDES, ...extraExcludes]),
    /** 参与索引的扩展名。 */
    extensions: configuredExtensions.length === 0 ? DEFAULT_EXTENSIONS : [...new Set(configuredExtensions)],
    /** 单次查询最多返回多少个位置（引用会截断）。 */
    maxResults: positiveInt(options.maxResults, 2000, 1, 100000),
    /** 单个文件最大字节数，超过就跳过索引。 */
    maxFileBytes: positiveInt(options.maxFileBytes, 2000000, 1024, 100 * 1024 * 1024),
    /** 单次索引最多收录多少个文件，防止误开超大目录。 */
    maxFiles: positiveInt(options.maxFiles, 40000, 1, 500000),
    /** 一次查询的时间预算（引用/实现都受它约束）。 */
    timeoutMs: positiveInt(options.timeoutMs, 5000, 100, 60000),
    /** 工作区增量刷新间隔：命中这个间隔才重新 stat 整个工作区。 */
    refreshIntervalMs: positiveInt(options.refreshIntervalMs, 3000, 0, 600000),
    /** 是否启用 Composer 外部（vendor）解析。 */
    composer: options.composer !== false,
    /** 外部类型闭包最多收录多少个类。 */
    externalLimit: positiveInt(options.externalLimit, 6000, 0, 100000),
    /** 解析器并发度（建索引时同时解析的文件数）。 */
    concurrency: positiveInt(options.concurrency, 8, 1, 64),
  }
}

/** 取 initialize 里的工作区 URI：优先 rootUri，其次第一个 workspaceFolders。 */
export function workspaceFolderUri(params) {
  if (typeof params?.rootUri === 'string' && params.rootUri !== '') return params.rootUri
  const folder = Array.isArray(params?.workspaceFolders) ? params.workspaceFolders[0] : undefined
  return typeof folder?.uri === 'string' ? folder.uri : ''
}

/** `file:` URI → 本机绝对路径；非 file 或坏 URI 返回空串。 */
export function rootPathOf(uri) {
  if (typeof uri !== 'string' || uri === '') return ''
  try {
    const path = fileURLToPath(uri)
    return isAbsolute(path) ? resolve(path) : ''
  } catch {
    return ''
  }
}

/** 工作区身份：根 URI 的 sha1 前 16 位。 */
export function workspaceIdOf(rootUri) {
  return createHash('sha1').update(String(rootUri ?? ''), 'utf8').digest('hex').slice(0, 16)
}

/** `child` 是否在 `parent` 内（含相等返回 false）。 */
export function isInside(parent, child) {
  if (parent === '' || child === '') return false
  const rel = relative(resolve(parent), resolve(child))
  if (rel === '') return false
  return !rel.startsWith('..') && !isAbsolute(rel)
}

/**
 * 该工作区的索引目录。
 *
 * 配置目录若落在工作区内，回退到默认根，避免把索引写进源码树。
 */
export function indexDirFor(config, rootPath, rootUri) {
  const id = workspaceIdOf(rootUri)
  const preferred = join(config.indexDir, id)
  if (isInside(rootPath, preferred)) {
    const fallback = join(defaultIndexRoot(), id)
    logWarn(`indexDir ${config.indexDir} is inside the workspace; using ${fallback}`)
    return fallback
  }
  return preferred
}

/**
 * Composer 外部（vendor）类型闭包。
 *
 * 工作区索引跳过 `vendor/`，但导航框架类（`Illuminate\...`、`Symfony\...`）仍然需要
 * 它们的声明。这里按 Composer 的 autoload 规则**按需**解析：
 *
 *   1. 从工作区代码里收集「被引用的类名」：`use` 导入、extends/implements/traits、
 *      类型标注、`new X`、`X::`、attribute、instanceof；
 *   2. 用 classmap / PSR-4 定位文件，只解析命中的单个文件；
 *   3. 沿父类/接口/Trait 继续向上，并带上成员的返回类型/属性类型（深度受上限约束）；
 *   4. `autoload.files` 里的函数文件（`helpers.php` 之类）整文件解析，函数/常量可导航。
 *
 * 结果随索引一起落盘，暖启动不再扫 vendor；Composer 依赖更新后由增量刷新重建。
 */

import { readFile, stat } from 'node:fs/promises'
import { relative } from 'node:path'
import { toPosix } from '../paths.mjs'
import { extractFile } from '../index/parse.mjs'
import { isBuiltinType, lightContext, simpleTypeName, expandTypeName } from '../resolve/types.mjs'
import { logInfo, logWarn, msOf } from '../log.mjs'
import { loadComposer, locateClassFiles } from './composer.mjs'

/** 外部闭包单次构建的时间上限。 */
const BUILD_BUDGET_MS = 20000

/** autoload files 最多解析多少个。 */
const MAX_AUTOLOAD_FILES = 300

/** 读一个文件并抽记录；读失败返回 undefined。 */
async function extractPath(absolutePath, posixPath, maxFileBytes, previous) {
  try {
    const info = await stat(absolutePath)
    if (info.size > maxFileBytes) return undefined
    const cached = previous.get(posixPath)
    if (cached !== undefined && cached.mtimeMs === info.mtimeMs && cached.size === info.size) return cached
    const text = await readFile(absolutePath, 'utf8')
    const record = await extractFile(text, posixPath)
    return {
      ...stripRecord(record),
      mtimeMs: info.mtimeMs,
      size: info.size,
      external: true,
    }
  } catch (error) {
    logWarn(`cannot index external ${posixPath}: ${error instanceof Error ? error.message : String(error)}`)
    return undefined
  }
}

/** 外部记录只保留查询需要的事实（标识符集合不落盘）。 */
function stripRecord(record) {
  const { names, typeRefs, hasError, ...rest } = record
  void names
  void typeRefs
  void hasError
  return rest
}

/** 把一个类型名展开为候选 FQN（跳过内建/相对关键字）。 */
function expandRef(record, rawText) {
  const simple = simpleTypeName(rawText)
  if (simple === '' || isBuiltinType(simple)) return []
  const lower = simple.toLowerCase()
  if (['self', 'static', 'parent', 'closure'].includes(lower)) return []
  return expandTypeName(lightContext(record), rawText).map((fqn) => fqn.replace(/^\\+/, ''))
}

/** 收集魔术转发描述符里的显式类名（`new Foo()` / `Foo::...`）。 */
function collectDescriptorRefs(descriptor, raw) {
  if (descriptor === undefined || descriptor === null || typeof descriptor !== 'object') return
  if (descriptor.kind === 'type' && typeof descriptor.name === 'string') raw.push(descriptor.name)
  collectDescriptorRefs(descriptor.receiver, raw)
  collectDescriptorRefs(descriptor.scope, raw)
}

/**
 * 收集一个记录里引用到的类名。
 *
 * 分成两组：`resolved` 是解析阶段已经展开过的 FQN（use 导入、extends/implements/
 * traits），不能再按当前命名空间展开一次；`raw` 是类型标注等原文，需要按该文件的
 * 命名空间与 use 规则展开。
 */
function referencesOf(record) {
  const resolved = []
  const raw = []
  for (const entry of record.uses?.classes ?? []) {
    if (entry?.fqn) resolved.push(entry.fqn)
  }
  for (const type of record.classes ?? []) {
    for (const text of [...(type.extends ?? []), ...(type.implements ?? []), ...(type.traits ?? [])]) resolved.push(text)
    for (const text of type.mixins ?? []) raw.push(text)
    for (const member of type.members ?? []) {
      raw.push(member.type, member.returnType, member.docTypes?.var, member.docTypes?.return)
      for (const parameter of member.params ?? []) raw.push(parameter.type, parameter.docType)
      collectDescriptorRefs(member.forward?.target, raw)
    }
    for (const member of type.docMethods ?? []) {
      raw.push(member.docTypes?.return)
      for (const parameter of member.params ?? []) raw.push(parameter.type, parameter.docType)
    }
    for (const member of type.docProperties ?? []) {
      raw.push(member.type, member.docTypes?.var)
    }
  }
  for (const fn of record.functions ?? []) {
    raw.push(fn.returnType, fn.docTypes?.return)
    for (const parameter of fn.params ?? []) raw.push(parameter.type, parameter.docType)
  }
  for (const ref of record.typeRefs ?? []) raw.push(ref)
  return { resolved, raw: raw.filter((text) => typeof text === 'string' && text.trim() !== '') }
}

/**
 * 构建外部闭包。
 *
 * @param {{ rootPath: string, config: object, files: Record<string, object>, previousFiles?: object[] }} options
 * @returns {Promise<{ externalFiles: object[], stats: object }>}
 */
export async function buildExternal({ rootPath, config, files, previousFiles = [] }) {
  const started = performance.now()
  const previousByPath = new Map()
  for (const record of previousFiles) if (record?.path) previousByPath.set(record.path, record)
  const hadPreviousFiles = previousByPath.size > 0
  if (config.composer !== true || config.externalLimit === 0) {
    return { changed: hadPreviousFiles, externalFiles: [], stats: { externalClasses: 0, externalFiles: 0, buildMs: 0, loaded: false } }
  }
  const composer = await loadComposer(rootPath)
  if (composer.loaded !== true) {
    return { changed: hadPreviousFiles, externalFiles: [], stats: { externalClasses: 0, externalFiles: 0, buildMs: Math.round(performance.now() - started), loaded: false } }
  }

  const previous = previousByPath

  const workspace = new Set()
  const indexedPaths = new Set()
  for (const record of Object.values(files)) {
    indexedPaths.add(String(record.path).toLowerCase())
    workspace.add(String(record.path).toLowerCase())
    for (const type of record.classes ?? []) workspace.add(type.fqn.toLowerCase())
  }

  const rootAbs = rootPath
  // 只跳过「已经建进主索引」的文件；`vendor/` 在工作区里但不在索引里，仍要按外部解析。
  const isIndexedWorkspaceFile = (absolutePath) => {
    const rel = toPosix(relative(rootAbs, absolutePath))
    return rel !== '' && !rel.startsWith('..') && !rel.startsWith('/') && indexedPaths.has(rel.toLowerCase())
  }

  const parsedPaths = new Set()
  const externalFiles = new Map()
  const externalByFqn = new Map()
  const externalFunctionsByFqn = new Map()
  const externalConstsByFqn = new Map()
  const queue = []
  const queued = new Set()

  const enqueue = (fqn) => {
    const key = String(fqn ?? '').toLowerCase()
    if (key === '' || queued.has(key) || workspace.has(key)) return
    queued.add(key)
    queue.push(fqn)
  }

  const registerRecord = (record) => {
    for (const type of record.classes ?? []) {
      type.record = record
      type.path = record.path
      externalByFqn.set(type.fqn.toLowerCase(), type)
    }
    for (const fn of record.functions ?? []) {
      fn.record = record
      fn.path = record.path
      externalFunctionsByFqn.set(fn.fqn.toLowerCase(), { member: fn, path: record.path })
    }
    for (const constant of record.consts ?? []) {
      constant.record = record
      constant.path = record.path
      if (!externalConstsByFqn.has(constant.fqn.toLowerCase())) {
        externalConstsByFqn.set(constant.fqn.toLowerCase(), { member: constant, path: record.path })
      }
    }
  }

  // 1. autoload files：函数/常量所在的文件（工作区内的已建进主索引）。
  for (const file of composer.files.slice(0, MAX_AUTOLOAD_FILES)) {
    if (isIndexedWorkspaceFile(file)) continue
    const posixPath = toPosix(file)
    const record = await extractPath(file, posixPath, config.maxFileBytes, previous)
    if (record === undefined) continue
    parsedPaths.add(posixPath)
    externalFiles.set(posixPath, record)
    registerRecord(record)
  }

  // 2. 根：工作区里直接引用到的类名。
  for (const record of Object.values(files)) {
    const refs = referencesOf(record)
    for (const fqn of refs.resolved) enqueue(fqn)
    for (const raw of refs.raw) {
      for (const fqn of expandRef(record, raw)) enqueue(fqn)
    }
  }

  // 3. BFS：逐层把父类/接口/Trait 与成员类型收进闭包。
  let cursor = 0
  while (cursor < queue.length) {
    if (performance.now() - started > BUILD_BUDGET_MS) {
      logWarn(`external closure stopped after ${config.externalLimit} classes / ${BUILD_BUDGET_MS}ms`)
      break
    }
    if (externalByFqn.size >= config.externalLimit) {
      logWarn(`external closure reached externalLimit ${config.externalLimit}`)
      break
    }
    const fqn = queue[cursor]
    cursor += 1
    if (externalByFqn.has(fqn.toLowerCase())) continue
    let handled = false
    for (const candidate of locateClassFiles(composer, fqn)) {
      const posixPath = toPosix(candidate)
      let record = externalFiles.get(posixPath)
      if (record === undefined && !parsedPaths.has(posixPath)) {
        record = await extractPath(candidate, posixPath, config.maxFileBytes, previous)
        parsedPaths.add(posixPath)
        if (record !== undefined) externalFiles.set(posixPath, record)
      }
      if (record === undefined) continue
      registerRecord(record)
      const refs = referencesOf(record)
      for (const target of refs.resolved) enqueue(target)
      for (const raw of refs.raw) {
        for (const target of expandRef(record, raw)) enqueue(target)
      }
      if (externalByFqn.has(fqn.toLowerCase())) break
    }
    if (handled === false && !externalByFqn.has(fqn.toLowerCase())) {
    }
  }

  const externalFilesList = [...externalFiles.values()].sort((left, right) => left.path.localeCompare(right.path))
  const changed = externalFilesList.length !== previous.size
    || externalFilesList.some((record) => previous.get(record.path) !== record)
  logInfo(`external closure: ${externalByFqn.size} classes, ${externalFilesList.length} files in ${msOf(started)}`)
  return {
    changed,
    externalFiles: externalFilesList,
    stats: {
      externalClasses: externalByFqn.size,
      externalFiles: externalFilesList.length,
      externalFunctions: externalFunctionsByFqn.size,
      buildMs: Math.round(performance.now() - started),
      loaded: true,
    },
  }
}

/** 外部记录 → 查询映射（暖启动时从索引重建）。 */
export function buildExternalMaps(externalFiles) {
  const externalByFqn = new Map()
  const externalFunctionsByFqn = new Map()
  const externalConstsByFqn = new Map()
  for (const record of externalFiles) {
    for (const type of record.classes ?? []) {
      type.record = record
      type.path = record.path
      externalByFqn.set(type.fqn.toLowerCase(), type)
    }
    for (const fn of record.functions ?? []) {
      fn.record = record
      fn.path = record.path
      externalFunctionsByFqn.set(fn.fqn.toLowerCase(), { member: fn, path: record.path })
    }
    for (const constant of record.consts ?? []) {
      constant.record = record
      constant.path = record.path
      if (!externalConstsByFqn.has(constant.fqn.toLowerCase())) {
        externalConstsByFqn.set(constant.fqn.toLowerCase(), { member: constant, path: record.path })
      }
    }
  }
  return { externalByFqn, externalFunctionsByFqn, externalConstsByFqn }
}

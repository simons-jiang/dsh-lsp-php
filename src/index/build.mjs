/**
 * 工作区索引构建与派生映射。
 *
 * 索引只保存「声明事实」：命名空间、use、类型/函数/常量的声明与成员签名。
 * 语法树不落盘，查询时按候选文件重新解析。构建是增量的：mtime 与 size 都没变的
 * 文件直接复用上一次的记录。
 */

import { readFile, stat } from 'node:fs/promises'
import { relative } from 'node:path'
import { toPosix } from '../paths.mjs'
import { logError, logInfo, logWarn, msOf } from '../log.mjs'
import { extractFile } from './parse.mjs'
import { listPhpFiles } from '../workspace.mjs'

/**
 * 构建派生映射。
 *
 * - `typesByFqn` / `typesByLowerName`：跨文件找类型；
 * - `subtypesByFqn`：实现/子类查询；
 * - `filesByName`：引用查询的候选文件过滤；
 * - `fileByPath`：相对路径 → 索引记录。
 *
 * 同时给每个声明挂上 `record` / `path`，解析器据此拿到声明所在文件的命名空间与 use。
 *
 * @param {Record<string, object>} files - 相对路径 → 文件记录。
 */
export function buildMaps(files) {
  const typesByFqn = new Map()
  const typesByLowerName = new Map()
  const subtypesByFqn = new Map()
  const filesByName = new Map()
  const fileByPath = new Map()
  const filesByUseFqn = new Map()
  const functionsByFqn = new Map()
  const functionsByLowerName = new Map()
  const constsByFqn = new Map()
  const methodsByLowerName = new Map()
  const propertiesByLowerName = new Map()
  const allTypes = []

  const pushName = (map, key, value) => {
    let list = map.get(key)
    if (list === undefined) {
      list = []
      map.set(key, list)
    }
    if (!list.includes(value)) list.push(value)
  }

  for (const record of Object.values(files)) {
    fileByPath.set(record.path, record)
    for (const kind of ['classes', 'functions', 'consts']) {
      for (const entry of record.uses?.[kind] ?? []) {
        if (entry?.fqn) pushName(filesByUseFqn, String(entry.fqn).toLowerCase(), record.path)
      }
    }
    for (const name of record.names ?? []) {
      let paths = filesByName.get(name)
      if (paths === undefined) {
        paths = new Set()
        filesByName.set(name, paths)
      }
      paths.add(record.path)
    }
    for (const type of record.classes ?? []) {
      type.record = record
      type.path = record.path
      allTypes.push(type)
      pushName(typesByFqn, type.fqn.toLowerCase(), type)
      pushName(typesByLowerName, type.name.toLowerCase(), type.fqn)
      for (const parent of [...(type.extends ?? []), ...(type.implements ?? []), ...(type.traits ?? [])]) {
        pushName(subtypesByFqn, String(parent).toLowerCase(), type.fqn)
      }
      for (const member of type.members ?? []) {
        if (member.kind === 'method') pushName(methodsByLowerName, member.name.toLowerCase(), { type, member })
        if (member.kind === 'property') pushName(propertiesByLowerName, member.name.toLowerCase(), { type, member })
      }
    }
    for (const fn of record.functions ?? []) {
      fn.record = record
      fn.path = record.path
      pushName(functionsByFqn, fn.fqn.toLowerCase(), { type: undefined, member: fn, path: record.path })
      pushName(functionsByLowerName, fn.name.toLowerCase(), { type: undefined, member: fn, path: record.path })
    }
    for (const constant of record.consts ?? []) {
      constant.record = record
      pushName(constsByFqn, constant.fqn.toLowerCase(), { type: undefined, member: constant, path: record.path })
    }
  }

  return {
    typesByFqn,
    typesByLowerName,
    subtypesByFqn,
    filesByName,
    filesByUseFqn,
    fileByPath,
    functionsByFqn,
    functionsByLowerName,
    constsByFqn,
    methodsByLowerName,
    propertiesByLowerName,
    allTypes,
  }
}

/** 并发跑一组异步任务，最多同时 `limit` 个。 */
async function mapLimit(items, limit, worker) {
  const results = new Array(items.length)
  let index = 0
  async function run() {
    for (;;) {
      const current = index
      index += 1
      if (current >= items.length) return
      results[current] = await worker(items[current], current)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run))
  return results
}

/**
 * 构建/刷新索引。
 *
 * @param {{
 *   rootPath: string,
 *   rootUri: string,
 *   config: object,
 *   previous?: Record<string, object>,
 *   onProgress?: (done: number, total: number) => void,
 * }} options
 */
export async function buildIndex({ rootPath, rootUri, config, previous = {}, onProgress }) {
  const started = performance.now()
  const { paths, truncated } = await listPhpFiles(rootPath, config)
  const files = {}
  let parsed = 0
  let reused = 0
  let added = 0
  let updated = 0
  let failed = 0
  let skipped = 0
  let totalBytes = 0

  const records = await mapLimit(paths, config.concurrency, async (absolutePath) => {
    const filePath = toPosix(relative(rootPath, absolutePath))
    try {
      const info = await stat(absolutePath)
      if (info.size > config.maxFileBytes) {
        skipped += 1
        logWarn(`skip ${filePath}: ${info.size} bytes > maxFileBytes ${config.maxFileBytes}`)
        return undefined
      }
      totalBytes += info.size
      const cached = previous[filePath]
      if (cached !== undefined && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
        reused += 1
        return cached
      }
      const text = await readFile(absolutePath, 'utf8')
      const record = await extractFile(text, filePath)
      parsed += 1
      if (cached === undefined) added += 1
      else updated += 1
      return {
        ...record,
        mtimeMs: info.mtimeMs,
        size: info.size,
      }
    } catch (error) {
      failed += 1
      logError(`cannot index ${filePath}`, error)
      return undefined
    }
  })

  for (const record of records) {
    if (record !== undefined) files[record.path] = record
  }
  if (onProgress !== undefined) onProgress(paths.length, paths.length)

  const fileCount = Object.keys(files).length
  let removed = 0
  for (const filePath of Object.keys(previous)) {
    if (files[filePath] === undefined) removed += 1
  }
  const changed = added > 0 || updated > 0 || removed > 0
  logInfo(`indexed ${fileCount} PHP files (${parsed} parsed, ${reused} reused, ${failed} failed, ${skipped} skipped, ${Math.round(totalBytes / 1024)} KB) in ${msOf(started)}${truncated ? ', truncated' : ''}`)

  return {
    version: 1,
    rootUri,
    files,
    changed,
    stats: { fileCount, parsed, reused, added, updated, removed, failed, skipped, totalBytes, truncated, buildMs: Math.round(performance.now() - started) },
  }
}

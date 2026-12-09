/**
 * 索引落盘与加载。
 *
 * 位置由 `config.mjs` 决定，永远在工作区之外：`<indexDir>/<workspaceId>/`。
 * 写入是原子的（临时文件 + rename），加载时版本或根 URI 不匹配就当作没有缓存。
 *
 * 索引只存「声明事实」，不存语法树、不存源码：读回之后按需重新解析查询涉及的文件。
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'
import { logWarn } from '../log.mjs'

/** 索引格式版本；结构变更时 +1。 */
export const INDEX_VERSION = 1

const INDEX_FILE = 'index.json.gz'
const MANIFEST_FILE = 'manifest.json'

/** 原子写一个文件：同目录临时文件 + rename。 */
async function writeAtomic(path, data) {
  const temporary = `${path}.tmp-${process.pid}-${Date.now()}`
  await writeFile(temporary, data)
  await rename(temporary, path)
}

/**
 * 保存索引。
 *
 * @param {string} indexDir - 该工作区的索引目录。
 * @param {{ rootUri: string, files: Record<string, object>, externalFiles?: object[] }} index
 */
export async function saveIndex(indexDir, index) {
  await mkdir(indexDir, { recursive: true })
  const files = index.files ?? {}
  const externalFiles = Array.isArray(index.externalFiles) ? index.externalFiles : []
  const payload = {
    version: INDEX_VERSION,
    rootUri: index.rootUri,
    files,
    externalFiles,
  }
  // 查询映射会给声明挂 `record` 反向引用；落盘时去掉，避免循环结构。
  const compressed = gzipSync(Buffer.from(JSON.stringify(payload, (key, value) => (key === 'record' ? undefined : value)), 'utf8'), { level: 9 })
  await writeAtomic(join(indexDir, INDEX_FILE), compressed)
  await writeAtomic(join(indexDir, MANIFEST_FILE), Buffer.from(JSON.stringify({
    version: INDEX_VERSION,
    rootUri: index.rootUri,
    fileCount: Object.keys(files).length,
    externalCount: externalFiles.length,
    updatedAt: new Date().toISOString(),
  }, null, 2), 'utf8'))
  return compressed.length
}

/**
 * 加载索引；没有缓存、版本不符或根 URI 不符时返回 undefined。
 *
 * @param {string} indexDir
 * @param {string} rootUri
 */
export async function loadIndex(indexDir, rootUri) {
  try {
    const manifest = JSON.parse(await readFile(join(indexDir, MANIFEST_FILE), 'utf8'))
    if (manifest?.version !== INDEX_VERSION || manifest?.rootUri !== rootUri) return undefined
    const payload = JSON.parse(gunzipSync(await readFile(join(indexDir, INDEX_FILE))).toString('utf8'))
    if (payload?.version !== INDEX_VERSION || payload?.rootUri !== rootUri) return undefined
    if (payload.files === null || typeof payload.files !== 'object') return undefined
    return {
      version: payload.version,
      rootUri: payload.rootUri,
      files: payload.files,
      externalFiles: Array.isArray(payload.externalFiles) ? payload.externalFiles : [],
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') logWarn(`cannot load index from ${indexDir}: ${error instanceof Error ? error.message : String(error)}`)
    return undefined
  }
}

/**
 * 工作区文件发现。
 *
 * 只读：不落盘、不跟随目录符号链接。排除规则按目录名匹配；以 `.` 开头的目录一律跳过，
 * 避免把 `.cache`、`.history` 这类工具目录也扫进来。
 */

import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { logWarn } from './log.mjs'

/**
 * 列出工作区内全部 PHP 文件的绝对路径，按字典序稳定排序。
 *
 * @param {string} rootPath - 工作区绝对路径。
 * @param {{ excludes: Set<string>, extensions: string[], maxFiles: number }} config
 * @returns {Promise<{ paths: string[], truncated: boolean }>}
 */
export async function listPhpFiles(rootPath, config) {
  const found = []
  let truncated = false
  async function walk(directory) {
    if (truncated) return
    let entries
    try {
      entries = await readdir(directory, { withFileTypes: true })
    } catch (error) {
      logWarn(`cannot read directory ${directory}: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    for (const entry of entries) {
      if (truncated) return
      // Dirent 来自 lstat：符号链接既不是目录也不是文件，这里直接跳过，防止环。
      if (entry.isSymbolicLink()) continue
      const absolute = join(directory, entry.name)
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.') || config.excludes.has(entry.name)) continue
        await walk(absolute)
        continue
      }
      if (!entry.isFile()) continue
      const lower = entry.name.toLowerCase()
      if (!config.extensions.some((extension) => lower.endsWith(extension))) continue
      if (found.length >= config.maxFiles) {
        truncated = true
        logWarn(`workspace has more than ${config.maxFiles} PHP files; index is truncated`)
        return
      }
      found.push(absolute)
    }
  }
  await walk(rootPath)
  found.sort()
  return { paths: found, truncated }
}

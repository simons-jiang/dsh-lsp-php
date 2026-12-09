/**
 * 路径约定：索引里一律 POSIX 斜杠，边界处再换回本机形式。
 */

import { join, sep } from 'node:path'

/** 本机路径 → POSIX 斜杠。 */
export function toPosix(path) {
  return sep === '/' ? path : path.split(sep).join('/')
}

/** 工作区根 + POSIX 相对路径 → 本机绝对路径。 */
export function fromPosix(root, relativePath) {
  const segments = String(relativePath).split('/').filter((segment) => segment !== '')
  return join(root, ...segments)
}

/** 是否落在给定目录内（含相等）。 */
export function startsWithPath(path, prefix) {
  return path === prefix || path.startsWith(`${prefix}/`)
}

/** 取 POSIX 路径的最后一段。 */
export function basenameOf(path) {
  const text = String(path ?? '').replace(/\/+$/, '')
  const index = text.lastIndexOf('/')
  return index < 0 ? text : text.slice(index + 1)
}

/** 取 POSIX 路径的父目录；没有父目录时返回空串。 */
export function dirnameOf(path) {
  const text = String(path ?? '').replace(/\/+$/, '')
  const index = text.lastIndexOf('/')
  return index <= 0 ? '' : text.slice(0, index)
}

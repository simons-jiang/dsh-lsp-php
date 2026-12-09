/**
 * 单文件上下文：文本、语法树、声明记录与作用域查询。
 *
 * 查询文件优先用 `didOpen` 的文本；其他文件按 mtime/size 读盘。AST 缓存有上限，
 * 淘汰时显式 `tree.delete()`，避免 wasm 内存随查询无限增长。
 */

import { readFile, stat } from 'node:fs/promises'
import { relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fromPosix, toPosix } from '../paths.mjs'
import { CLASS_NODE_TYPES, extractFile, parseSource, rangeOf } from '../index/parse.mjs'
import { useMapsOf } from './types.mjs'
import { logWarn } from '../log.mjs'

const MAX_CONTEXTS = 64

/** 位置是否落在节点范围内（结束列按半开区间处理，允许光标停在名字末尾）。 */
export function nodeContains(node, position) {
  const start = node.startPosition
  const end = node.endPosition
  if (position.line < start.row || position.line > end.row) return false
  if (position.line === start.row && position.character < start.column) return false
  if (position.line === end.row && position.character > end.column) return false
  return true
}

/** 一个已解析文件的上下文。 */
export class FileContext {
  constructor({ rootPath, relPath, text, tree, record, absPath }) {
    this.rootPath = rootPath
    this.relPath = relPath
    this.absPath = absPath ?? fromPosix(rootPath, relPath)
    this.text = text
    this.tree = tree
    // 查询时重新解析出来的记录不在索引里：补上 path/record，位置计算才能拿到文件。
    for (const type of record.classes ?? []) {
      type.path = relPath
      type.record = record
    }
    for (const fn of record.functions ?? []) {
      fn.path = relPath
      fn.record = record
    }
    for (const constant of record.consts ?? []) {
      constant.path = relPath
      constant.record = record
    }
    this.record = record
    this.namespace = record.namespace
    this.uses = useMapsOf(record.uses)
    this.classes = record.classes
    this.functions = record.functions
    this.consts = record.consts
    this.lines = text.split('\n')
  }

  /** 光标处最小节点。 */
  nodeAt(position) {
    return this.tree.rootNode.descendantForPosition({
      row: position.line,
      column: position.character,
    })
  }

  /** 节点所在类/接口/Trait/枚举的 FQN；不在里面时返回空串。 */
  enclosingClassFqn(node) {
    const names = []
    let current = node
    while (current !== null) {
      if (CLASS_NODE_TYPES.has(current.type)) {
        const nameNode = current.childForFieldName('name')
        if (nameNode !== null) names.unshift(nameNode.text)
      }
      current = current.parent
    }
    if (names.length === 0) return ''
    return [this.namespace, ...names].filter((part) => part !== '').join('\\')
  }

  /** 节点所在的函数/方法节点（用于局部变量作用域）。 */
  enclosingFunction(node) {
    let current = node
    while (current !== null) {
      if (current.type === 'function_definition'
        || current.type === 'method_declaration'
        || current.type === 'anonymous_function'
        || current.type === 'arrow_function') {
        return current
      }
      current = current.parent
    }
    return undefined
  }

  /** 同文件里按简单名找类型声明。 */
  localClasses(name) {
    const lower = name.toLowerCase()
    return this.classes.filter((type) => type.name.toLowerCase() === lower)
  }

  /** 同文件里按 FQN 找类型声明（PHP 类名大小写不敏感）。 */
  typeByFqn(fqn) {
    const lower = fqn.toLowerCase()
    return this.classes.find((type) => type.fqn.toLowerCase() === lower)
  }

  /** 0 基行文本。 */
  lineAt(row) {
    return this.lines[row] ?? ''
  }

  /** 节点范围。 */
  rangeOf(node) {
    return rangeOf(node)
  }

  /** 释放语法树（缓存淘汰时调用）。 */
  dispose() {
    try {
      this.tree.delete()
    } catch {
      // 已释放或解析失败时忽略。
    }
  }
}

/** 文件上下文缓存。 */
export class ContextStore {
  /**
   * @param {{ rootPath: string, maxFileBytes: number }} options
   */
  constructor({ rootPath, maxFileBytes }) {
    this.rootPath = rootPath
    this.maxFileBytes = maxFileBytes
    this.cache = new Map()
  }

  /** 按相对路径取上下文；传入 text 时优先使用（didOpen 的当前文本）。 */
  async get(relPath, text) {
    const cached = this.cache.get(relPath)
    if (text !== undefined) {
      if (cached !== undefined && cached.text === text) {
        this.touch(relPath, cached)
        return cached
      }
      if (Buffer.byteLength(text, 'utf8') > this.maxFileBytes) {
        logWarn(`skip ${relPath}: text exceeds maxFileBytes`)
        return undefined
      }
      return this.parse(relPath, text)
    }

    const absPath = fromPosix(this.rootPath, relPath)
    let info
    try {
      info = await stat(absPath)
    } catch {
      return undefined
    }
    if (cached !== undefined && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
      this.touch(relPath, cached)
      return cached
    }
    if (info.size > this.maxFileBytes) {
      logWarn(`skip ${relPath}: ${info.size} bytes > maxFileBytes ${this.maxFileBytes}`)
      return undefined
    }
    let content
    try {
      content = await readFile(absPath, 'utf8')
    } catch (error) {
      logWarn(`cannot read ${relPath}: ${error instanceof Error ? error.message : String(error)}`)
      return undefined
    }
    const context = await this.parse(relPath, content)
    context.mtimeMs = info.mtimeMs
    context.size = info.size
    return context
  }

  async parse(relPath, text) {
    const tree = await parseSource(text)
    const record = await extractFile(text, relPath, { tree })
    const context = new FileContext({ rootPath: this.rootPath, relPath, text, tree, record })
    const previous = this.cache.get(relPath)
    if (previous !== undefined) previous.dispose()
    this.cache.set(relPath, context)
    this.evict()
    return context
  }

  touch(relPath, context) {
    this.cache.delete(relPath)
    this.cache.set(relPath, context)
  }

  evict() {
    while (this.cache.size > MAX_CONTEXTS) {
      const [oldestKey, oldest] = this.cache.entries().next().value
      this.cache.delete(oldestKey)
      oldest.dispose()
    }
  }

  /** 按 file URI 取上下文；URI 必须落在工作区内。 */
  async getByUri(uri, text, documents) {
    let absPath
    try {
      absPath = fileURLToPath(uri)
    } catch {
      return undefined
    }
    const relPath = toPosix(relative(this.rootPath, absPath))
    if (relPath === '' || relPath.startsWith('..')) return undefined
    const open = documents?.get(uri)
    return this.get(relPath, text ?? open?.getText())
  }

  dispose() {
    for (const context of this.cache.values()) context.dispose()
    this.cache.clear()
  }
}

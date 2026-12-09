/**
 * Composer 自动加载解析。
 *
 * 工作区索引刻意跳过 `vendor/`（体积与建索引耗时都是数量级差），要导航框架类时
 * 按 Composer 的 autoload 规则定位单个文件、按需解析，而不是把整个 vendor 建进索引。
 *
 * 读取顺序（后一份更准确，覆盖前一份）：
 *   1. `composer.json` 的 `autoload` / `autoload-dev`（psr-4 / psr-0 / classmap / files）；
 *   2. `vendor/composer/autoload_namespaces.php`（psr-0）；
 *   3. `vendor/composer/autoload_psr4.php`（psr-4）；
 *   4. `vendor/composer/autoload_classmap.php`（classmap，通常包含全部已装类）；
 *   5. `vendor/composer/autoload_files.php`（files，函数/常量所在的文件）。
 *
 * 这些 PHP 文件都是 `return array(...)` 的字面量，只用到 `__DIR__`、`dirname()`、
 * 字符串拼接和两个局部变量；这里用一个只认识这几种语法的求值器解析，不执行 PHP。
 */

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { toPosix } from '../paths.mjs'
import { logInfo, logWarn } from '../log.mjs'

/** 文件存在性读取：不存在返回 undefined，不抛错。 */
async function readOptional(path) {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }
}

/** PHP 单引号 / 双引号字符串去引号并反转义（只处理常见转义）。 */
function unquote(text) {
  const trimmed = text.trim()
  if (trimmed.length < 2) return trimmed
  const quote = trimmed[0]
  if ((quote !== '\'' && quote !== '"') || trimmed[trimmed.length - 1] !== quote) return trimmed
  const body = trimmed.slice(1, -1)
  return body
    .replace(/\\(['"\\])/g, '$1')
    .replace(/\\\\/g, '\\')
}

/** 按顶层分隔符切分（忽略引号与括号里的分隔符）。 */
function splitTopLevel(text, separator) {
  const parts = []
  let current = ''
  let depth = 0
  let quote = ''
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index]
    if (quote !== '') {
      current += character
      if (character === '\\' && index + 1 < text.length) {
        current += text[index + 1]
        index += 1
        continue
      }
      if (character === quote) quote = ''
      continue
    }
    if (character === '\'' || character === '"') {
      quote = character
      current += character
      continue
    }
    if (character === '(' || character === '[') depth += 1
    if (character === ')' || character === ']') depth -= 1
    if (character === separator && depth === 0) {
      parts.push(current)
      current = ''
      continue
    }
    current += character
  }
  if (current.trim() !== '') parts.push(current)
  return parts
}

/** 找顶层 `=>` 的位置；没有返回 -1。 */
function topLevelArrow(text) {
  let depth = 0
  let quote = ''
  for (let index = 0; index < text.length - 1; index += 1) {
    const character = text[index]
    if (quote !== '') {
      if (character === '\\') {
        index += 1
        continue
      }
      if (character === quote) quote = ''
      continue
    }
    if (character === '\'' || character === '"') {
      quote = character
      continue
    }
    if (character === '(' || character === '[') depth += 1
    if (character === ')' || character === ']') depth -= 1
    if (depth === 0 && character === '=' && text[index + 1] === '>') return index
  }
  return -1
}

/** 取 `array(...)` 或 `[...]` 里的元素文本。 */
function arrayBody(text) {
  const trimmed = text.trim()
  const open = trimmed.indexOf('(') >= 0 && trimmed.startsWith('array') ? trimmed.indexOf('(') : trimmed.indexOf('[')
  if (open < 0) return ''
  const close = trimmed.lastIndexOf(trimmed[open] === '(' ? ')' : ']')
  if (close <= open) return ''
  return trimmed.slice(open + 1, close)
}

/** 求值一个路径表达式：字符串、`$变量`、`__DIR__`、`dirname(...)` 与 `.` 拼接。 */
function evaluatePath(expression, variables, fileDir) {
  const parts = splitTopLevel(expression, '.')
  if (parts.length === 0) return ''
  let result = ''
  for (const part of parts) {
    const value = evaluateTerm(part.trim(), variables, fileDir)
    if (value === undefined) return ''
    result += value
  }
  return result
}

/** 求值单个路径项；不认识的语法返回 undefined。 */
function evaluateTerm(term, variables, fileDir) {
  if (term === '') return ''
  if (term.startsWith('$')) return variables[term.slice(1)] ?? ''
  if (term === '__DIR__') return fileDir
  if (term.startsWith('dirname(')) {
    const inner = arrayBody(term.replace(/^dirname/, 'array'))
    const args = splitTopLevel(inner, ',')
    const base = evaluatePath(args[0] ?? '', variables, fileDir)
    const levels = args.length > 1 ? Number.parseInt(args[1].trim(), 10) : 1
    if (base === '') return ''
    let current = base
    for (let index = 0; index < (Number.isFinite(levels) ? levels : 1); index += 1) {
      const cut = current.lastIndexOf('/')
      current = cut <= 0 ? current : current.slice(0, cut)
    }
    return current
  }
  if (term.startsWith('\'') || term.startsWith('"')) return unquote(term)
  return undefined
}

/** 解析 `$name = dirname(...)` / `$name = __DIR__` 这类局部变量。 */
function parseVariables(text, fileDir) {
  const variables = {}
  for (const line of text.split('\n')) {
    const match = /^\s*\$([A-Za-z_]\w*)\s*=\s*(.+);\s*$/.exec(line)
    if (match === null) continue
    const value = evaluatePath(match[2].trim(), variables, fileDir)
    if (value !== '') variables[match[1]] = value
  }
  return variables
}

/**
 * 解析 `return array(...)` 形式的 Composer 自动加载文件。
 *
 * @returns {Map<string, string[]>} key → 目录/文件路径数组（值表达式未知的条目丢弃）
 */
function parseAutoloadFile(text, fileDir) {
  const variables = parseVariables(text, fileDir)
  const returnIndex = text.indexOf('return')
  if (returnIndex < 0) return new Map()
  const body = arrayBody(text.slice(returnIndex + 'return'.length))
  if (body === '') return new Map()
  const entries = new Map()
  for (const rawEntry of splitTopLevel(body, ',')) {
    const entry = rawEntry.trim()
    if (entry === '') continue
    const arrow = topLevelArrow(entry)
    if (arrow < 0) continue
    const keyCandidate = entry.slice(0, arrow).trim()
    if (!keyCandidate.startsWith('\'') && !keyCandidate.startsWith('"')) continue
    const key = unquote(keyCandidate)
    const valueText = entry.slice(arrow + 2).trim()
    const values = []
    if (valueText.startsWith('array') || valueText.startsWith('[')) {
      for (const item of splitTopLevel(arrayBody(valueText), ',')) {
        const value = evaluatePath(item.trim(), variables, fileDir)
        if (value !== '') values.push(value)
      }
    } else {
      const value = evaluatePath(valueText, variables, fileDir)
      if (value !== '') values.push(value)
    }
    if (values.length === 0) continue
    entries.set(key, values)
  }
  return entries
}

/** 把 PSR-4 / PSR-0 前缀表收成长度降序的数组，便于最长前缀匹配。 */
function normalizePrefixes(map) {
  return [...map.entries()]
    .sort((left, right) => right[0].length - left[0].length)
    .map(([prefix, dirs]) => ({ prefix, dirs }))
}

/** `composer.json` 的 autoload / autoload-dev 段。 */
function composerJsonMaps(json) {
  const psr4 = new Map()
  const psr0 = new Map()
  const classmap = []
  const files = []
  for (const section of ['autoload', 'autoload-dev']) {
    const block = json?.[section]
    if (block === null || typeof block !== 'object') continue
    for (const [prefix, value] of Object.entries(block['psr-4'] ?? {})) {
      const dirs = Array.isArray(value) ? value : [value]
      psr4.set(prefix, dirs.filter((dir) => typeof dir === 'string'))
    }
    for (const [prefix, value] of Object.entries(block['psr-0'] ?? {})) {
      const dirs = Array.isArray(value) ? value : [value]
      psr0.set(prefix, dirs.filter((dir) => typeof dir === 'string'))
    }
    for (const entry of block.classmap ?? []) if (typeof entry === 'string') classmap.push(entry)
    for (const entry of block.files ?? []) if (typeof entry === 'string') files.push(entry)
  }
  return { psr4, psr0, classmap, files }
}

/**
 * 读取并合并一个工作区的 Composer 自动加载信息。
 *
 * @param {string} rootPath - 工作区绝对路径（POSIX 或本机形式均可）。
 * @returns {Promise<object>} `{ loaded, root, psr4, psr0, classmap, files }`
 */
export async function loadComposer(rootPath) {
  const root = rootPath
  const psr4 = new Map()
  const psr0 = new Map()
  const classmap = new Map()
  const files = new Set()
  let loaded = false

  const composerJsonText = await readOptional(join(root, 'composer.json'))
  if (composerJsonText !== undefined) {
    try {
      const json = JSON.parse(composerJsonText)
      const maps = composerJsonMaps(json)
      for (const [prefix, dirs] of maps.psr4) psr4.set(prefix, dirs.map((dir) => join(root, dir)))
      for (const [prefix, dirs] of maps.psr0) psr0.set(prefix, dirs.map((dir) => join(root, dir)))
      // classmap 段只有路径、没有类名，无法直接建映射；Composer 生成的
      // `vendor/composer/autoload_classmap.php` 才是类名 → 文件的权威来源。
      for (const entry of maps.files) files.add(join(root, entry))
      loaded = true
    } catch (error) {
      logWarn(`composer.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const composerDir = join(root, 'vendor', 'composer')
  const namespaces = await readOptional(join(composerDir, 'autoload_namespaces.php'))
  const psr4File = await readOptional(join(composerDir, 'autoload_psr4.php'))
  const classmapFile = await readOptional(join(composerDir, 'autoload_classmap.php'))
  const filesFile = await readOptional(join(composerDir, 'autoload_files.php'))

  // 这些文件里的路径由 `__DIR__` + 字符串拼接求值；统一用 POSIX 斜杠，
  // 否则 Windows 上 `dirname()` 按 `/` 切分会算错。
  const composerDirPosix = toPosix(composerDir)
  if (namespaces !== undefined) {
    for (const [prefix, dirs] of parseAutoloadFile(namespaces, composerDirPosix)) psr0.set(prefix, dirs)
    loaded = true
  }
  if (psr4File !== undefined) {
    for (const [prefix, dirs] of parseAutoloadFile(psr4File, composerDirPosix)) psr4.set(prefix, dirs)
    loaded = true
  }
  if (classmapFile !== undefined) {
    for (const [name, dirs] of parseAutoloadFile(classmapFile, composerDirPosix)) {
      if (dirs.length > 0) classmap.set(name, dirs[0])
    }
    loaded = true
  }
  if (filesFile !== undefined) {
    for (const dirs of parseAutoloadFile(filesFile, composerDirPosix).values()) {
      for (const file of dirs) files.add(file)
    }
    loaded = true
  }

  if (loaded) {
    logInfo(`composer: ${classmap.size} classmap entries, ${psr4.size} PSR-4 prefixes, ${psr0.size} PSR-0 prefixes, ${files.size} files`)
  }
  return {
    loaded,
    root,
    psr4: normalizePrefixes(psr4),
    psr0: normalizePrefixes(psr0),
    classmap,
    files: [...files].sort(),
  }
}

/** PSR-4 / PSR-0 规则下的候选文件路径（不检查存在性）。 */
function candidatePathsFor(prefixes, fqn, separators) {
  const paths = []
  for (const { prefix, dirs } of prefixes) {
    if (prefix !== '' && !fqn.startsWith(prefix)) continue
    const remainder = fqn.slice(prefix.length)
    if (remainder === '') continue
    for (const dir of dirs) {
      const parts = separators ? remainder.split('\\') : [remainder.replaceAll('\\', '/')]
      paths.push(join(dir, ...parts.flatMap((part) => part.split('/'))) + '.php')
    }
    // 最长前缀命中后不再尝试更短前缀。
    if (prefix !== '' || prefixes.length === 1) break
  }
  return paths
}

/**
 * 按 FQN 定位 Composer 里的文件。
 *
 * 只返回「声称存在」的路径；调用方读盘失败时再忽略。
 *
 * @param {object} composer - `loadComposer()` 的结果。
 * @param {string} fqn - 不含前导反斜杠的全限定名。
 * @returns {string[]} 候选绝对路径，最可能在前。
 */
export function locateClassFiles(composer, fqn) {
  const name = String(fqn ?? '').replace(/^\\+/, '')
  if (name === '' || composer === undefined || composer.loaded !== true) return []
  const exact = composer.classmap.get(name)
  if (exact !== undefined) return [exact]
  const paths = [
    ...candidatePathsFor(composer.psr4, name, true),
    ...candidatePathsFor(composer.psr0, name, false),
  ]
  return [...new Set(paths)]
}

/** autoload `files` 里声明的文件（函数/常量），按体积从大到小排序不必要，保持稳定。 */
export function composerFunctionFiles(composer) {
  return composer?.loaded === true ? composer.files : []
}

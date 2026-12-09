/**
 * PHP 类型名解析与类型层级工具。
 *
 * PHP 的类名解析规则与 Java 不同：无前导反斜杠的限定名先按 `use` 别名展开，
 * 再落到当前命名空间；没有「先查全局再查包」的回退。这里按运行时规则解析，
 * 只在完全找不到时做一次「全局同名类型」的兜底（内建类常见的写法）。
 */

/** 去掉前导 `?` 与空白。 */
export function trimNullable(text) {
  return String(text ?? '').trim().replace(/^\?/, '').trim()
}

/** 类型表达式里的第一个具名类型（去掉泛型参数、可空、联合/交集）。 */
export function simpleTypeName(text) {
  const normalized = trimNullable(text)
  if (normalized === '') return ''
  const withoutGenerics = normalized.replace(/<.*$/s, '')
  const first = withoutGenerics.split(/[|&]/)[0]?.trim() ?? ''
  return first.replace(/\[\]$/, '').replace(/^\\+/, '')
}

/** 类型是不是内建标量/伪类型。 */
export function isBuiltinType(name) {
  const lower = name.toLowerCase()
  return [
    '', 'void', 'never', 'mixed', 'null', 'false', 'true', 'bool', 'boolean', 'int', 'integer',
    'float', 'double', 'string', 'array', 'object', 'callable', 'iterable', 'resource',
    'static', 'self', 'parent', '$this', 'class-string', 'list', 'scalar', 'numeric',
  ].includes(lower)
}

/** 泛型参数按顶层逗号切分。 */
export function splitTypeArguments(text) {
  const parts = []
  let depth = 0
  let current = ''
  for (const character of text) {
    if (character === '<') depth += 1
    if (character === '>') depth -= 1
    if (character === ',' && depth === 0) {
      parts.push(current.trim())
      current = ''
      continue
    }
    current += character
  }
  if (current.trim() !== '') parts.push(current.trim())
  return parts
}

/**
 * 从类型表达式里取「数组元素类型」。
 *
 * 覆盖 `Order[]`、`array<Order>`、`list<Order>`、`iterable<Order>`、
 * `Collection<int, Order>`、`array<int, Order>`。
 */
export function elementTypeOf(text) {
  const normalized = trimNullable(text)
  if (normalized === '') return ''
  const suffix = /^(.+?)\[\]$/.exec(normalized)
  if (suffix !== null) return simpleTypeName(suffix[1])
  const generic = /^([\w\\]+)\s*<(.+)>$/s.exec(normalized)
  if (generic === null) return ''
  const container = generic[1].toLowerCase()
  if (!['array', 'list', 'iterable', 'non-empty-array', 'non-empty-list', 'traversable'].includes(container)
    && !container.endsWith('collection')) {
    return ''
  }
  const argumentsList = splitTypeArguments(generic[2])
  return simpleTypeName(argumentsList[argumentsList.length - 1] ?? '')
}

/**
 * 索引里的 `uses`（数组形式）→ 查询用的 Map。
 *
 * 别名大小写不敏感（PHP 类名/函数名都不区分大小写）。
 */
export function useMapsOf(uses) {
  const classes = new Map()
  const functions = new Map()
  const consts = new Map()
  for (const entry of uses?.classes ?? []) {
    if (entry?.fqn) classes.set(String(entry.alias ?? entry.fqn.split('\\').pop()).toLowerCase(), entry.fqn)
  }
  for (const entry of uses?.functions ?? []) {
    if (entry?.fqn) functions.set(String(entry.alias ?? entry.fqn.split('\\').pop()).toLowerCase(), entry.fqn)
  }
  for (const entry of uses?.consts ?? []) {
    if (entry?.fqn) consts.set(String(entry.alias ?? entry.fqn.split('\\').pop()).toLowerCase(), entry.fqn)
  }
  return { classes, functions, consts }
}

/** 索引记录 → 轻量上下文（只要 namespace / uses / classes，没有语法树）。 */
export function lightContext(record) {
  return {
    relPath: record.path,
    record,
    namespace: record.namespace,
    uses: useMapsOf(record.uses),
    classes: record.classes,
    functions: record.functions,
    consts: record.consts,
  }
}

/** 类型声明 → 它自己所在文件的轻量上下文。 */
export function contextOfType(index, type) {
  const record = type.record ?? index.maps.fileByPath.get(type.path)
  if (record !== undefined) return lightContext(record)
  return lightContext({
    path: type.path,
    namespace: type.namespace ?? '',
    uses: type.uses ?? { classes: [], functions: [], consts: [] },
    classes: [],
    functions: [],
    consts: [],
  })
}

/** 大小写不敏感地按 FQN 找类型声明（工作区优先，其次外部源码）。 */
export function typeDeclOf(index, fqn) {
  const key = String(fqn ?? '').toLowerCase()
  if (key === '') return undefined
  const local = index.maps.typesByFqn.get(key)
  if (local !== undefined) return local[0]
  return index.externalType?.(fqn)
}

/**
 * 把一个类型名按当前文件的命名空间/`use` 规则展开成全限定名。
 *
 * @returns {string[]} 候选 FQN，最可能在前。
 */
export function expandTypeName(context, text) {
  const raw = String(text ?? '').trim()
  const name = simpleTypeName(text)
  if (name === '') return []
  // 前导反斜杠必须看原文：simpleTypeName 已经把它剥掉了。
  if (raw.startsWith('\\')) return [name]
  const lower = name.toLowerCase()
  if (lower === 'self' || lower === 'static' || lower === '$this') {
    return context?.selfFqn === undefined || context.selfFqn === '' ? [] : [context.selfFqn]
  }
  if (lower === 'parent') {
    const parent = context?.parentFqn ?? ''
    return parent === '' ? [] : [parent]
  }
  const segments = name.split('\\')
  const first = segments[0]
  const alias = context?.uses?.classes?.get(first.toLowerCase())
  if (alias !== undefined) {
    return [[alias, ...segments.slice(1)].join('\\')]
  }
  const namespace = context?.namespace ?? ''
  const relative = namespace === '' ? name : `${namespace}\\${name}`
  // 限定名（`Foo\Bar`）：PHP 只按「首段别名或当前命名空间」展开，不查全局。
  if (segments.length > 1) return [relative]
  return [relative, name]
}

/**
 * 类型候选：先工作区索引，再 Composer 外部类型；最后才考虑全局同名兜底。
 *
 * @returns {object[]} 类型声明记录，最可能在前。
 */
export function resolveTypeCandidates(index, context, text) {
  const names = expandTypeName(context, text)
  const candidates = []
  const seen = new Set()
  for (const name of names) {
    const type = typeDeclOf(index, name)
    if (type === undefined) continue
    const key = type.fqn.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    candidates.push(type)
  }
  if (candidates.length > 0) return candidates
  // 兜底：全局命名空间里的同名类型（内建类/全局类常见的写法）。
  const simple = simpleTypeName(text)
  if (simple !== '' && !simple.includes('\\')) {
    for (const fqn of index.maps.typesByLowerName.get(simple.toLowerCase()) ?? []) {
      const type = typeDeclOf(index, fqn)
      if (type === undefined) continue
      const key = type.fqn.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      candidates.push(type)
      if (candidates.length >= 2) break
    }
  }
  return candidates
}

/** 第一个候选类型。 */
export function resolveFirstType(index, context, text) {
  return resolveTypeCandidates(index, context, text)[0]
}

/** 直接父级（extends / implements / traits），按声明记录返回（外部类型只有占位记录）。 */
export function supertypesOf(index, type) {
  const result = []
  const seen = new Set()
  for (const fqn of [...(type.extends ?? []), ...(type.implements ?? []), ...(type.traits ?? [])]) {
    const key = String(fqn).toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    const decl = typeDeclOf(index, fqn)
    if (decl !== undefined) {
      result.push(decl)
      continue
    }
    result.push({ fqn, name: fqn.split('\\').pop(), external: true, members: [] })
  }
  return result
}

/**
 * 工作区内某个类型的全部子类型（含间接）。
 *
 * @returns {string[]} 子类型 FQN。
 */
export function subtypeClosure(index, fqn) {
  const found = []
  const seen = new Set([String(fqn).toLowerCase()])
  let frontier = [...seen]
  while (frontier.length > 0) {
    const next = []
    for (const parentKey of frontier) {
      for (const child of index.maps.subtypesByFqn.get(parentKey) ?? []) {
        const key = child.toLowerCase()
        if (seen.has(key)) continue
        seen.add(key)
        found.push(child)
        next.push(key)
      }
    }
    frontier = next
  }
  return found
}

/** 判断 candidate 是否是 base 的子类型（含自身）。 */
export function isSubtype(index, candidateFqn, baseFqn) {
  const candidate = String(candidateFqn).toLowerCase()
  const base = String(baseFqn).toLowerCase()
  if (candidate === base) return true
  return subtypeClosure(index, baseFqn).some((fqn) => fqn.toLowerCase() === candidate)
}

/**
 * 类型成员查找：方法、属性、类常量、枚举 case，以及类型层级遍历。
 *
 * 查找顺序按 PHP 的语义：自己 → trait → 父类 → 接口。PHP 没有重载，
 * 同名方法以最先命中的为准；方法名大小写不敏感，属性名与常量名大小写敏感。
 */

import { contextOfType, resolveTypeCandidates, typeDeclOf } from './types.mjs'
import { propertyTypeOf, returnTypeOf } from './member-type.mjs'

/** 类型层级（含自己），按查找优先级排列。 */
export function hierarchyOf(index, type) {
  const order = []
  const visited = new Set()
  const queue = [type]
  while (queue.length > 0) {
    const current = queue.shift()
    if (current === undefined || current === null) continue
    const key = String(current.fqn ?? '').toLowerCase()
    if (key === '' || visited.has(key)) continue
    visited.add(key)
    order.push(current)
    const parents = []
    for (const fqn of [...(current.traits ?? []), ...(current.extends ?? []), ...(current.implements ?? [])]) {
      const decl = typeDeclOf(index, fqn)
      if (decl !== undefined) parents.push(decl)
      else parents.push({ fqn, name: String(fqn).split('\\').pop(), external: true, members: [] })
    }
    queue.push(...parents)
  }
  return order
}

/**
 * 当前类型声明的 mixin 类型（`@mixin Foo`，按声明文件的 namespace/use 展开）。
 * 找不到声明时返回空数组；mixin 只增强成员查找，不改变子类型关系。
 */
function mixinTypesOf(index, type) {
  const result = []
  const context = contextOfType(index, type)
  for (const raw of type.mixins ?? []) {
    for (const candidate of resolveTypeCandidates(index, context, raw)) {
      if (!result.includes(candidate)) result.push(candidate)
    }
  }
  return result
}

/** 在当前类型层级里找方法；返回 `{ type, member }`。 */
export function findMethod(index, type, name, seen = new Set()) {
  if (type === undefined || type === null || type.external === true) return undefined
  const lower = name.toLowerCase()
  const key = `method:${String(type.fqn ?? '').toLowerCase()}:${lower}`
  if (seen.has(key)) return undefined
  seen.add(key)
  const hierarchy = hierarchyOf(index, type)
  for (const current of hierarchy) {
    const member = (current.members ?? []).find((entry) => entry.kind === 'method' && entry.name.toLowerCase() === lower)
    if (member !== undefined) return { type: current, member }
  }
  // `@mixin` 暴露的是被 mixin 类型的真实成员；优先于类上的虚拟 @method 标签。
  for (const current of hierarchy) {
    for (const mixin of mixinTypesOf(index, current)) {
      const found = findMethod(index, mixin, name, seen)
      if (found !== undefined) return found
    }
  }
  // PHPDoc 的 `@method` 是声明事实的补充（框架魔术方法通常只写在这里）。
  for (const current of hierarchy) {
    const member = (current.docMethods ?? []).find((entry) => entry.name.toLowerCase() === lower)
    if (member !== undefined) return { type: current, member }
  }
  return undefined
}

/** 在当前类型层级里找属性（含构造器提升）。 */
export function findProperty(index, type, name, seen = new Set()) {
  if (type === undefined || type === null || type.external === true) return undefined
  const key = `property:${String(type.fqn ?? '').toLowerCase()}:${name}`
  if (seen.has(key)) return undefined
  seen.add(key)
  const hierarchy = hierarchyOf(index, type)
  for (const current of hierarchy) {
    const member = (current.members ?? []).find((entry) => entry.kind === 'property' && entry.name === name)
    if (member !== undefined) return { type: current, member }
  }
  for (const current of hierarchy) {
    for (const mixin of mixinTypesOf(index, current)) {
      const found = findProperty(index, mixin, name, seen)
      if (found !== undefined) return found
    }
  }
  for (const current of hierarchy) {
    const member = (current.docProperties ?? []).find((entry) => entry.name === name)
    if (member !== undefined) return { type: current, member }
  }
  return undefined
}

/** 类型引用 → 第一个可解析的类型声明。 */
function typeFromRef(index, ref) {
  if (ref === undefined || ref === null) return undefined
  return resolveTypeCandidates(index, ref.context, ref.text)[0]
}

/**
 * 求值魔术方法转发目标描述符。
 *
 * `receiverType` 是发起魔术调用的实际接收者（trait 里的 `$this` / `new static`
 * 也应该指它）；`ownerType` 是声明 `__call` 的类型，只用于解析显式类名。
 */
function forwardTargetType(index, receiverType, ownerType, descriptor, seen = new Set()) {
  if (descriptor === undefined || descriptor === null || typeof descriptor !== 'object') return undefined
  if (descriptor.kind === 'this') return receiverType
  if (descriptor.kind === 'type') {
    return resolveTypeCandidates(index, contextOfType(index, ownerType), descriptor.name)[0]
  }
  if (descriptor.kind === 'scope') {
    if (descriptor.name === 'self' || descriptor.name === 'static') return receiverType
    if (descriptor.name === 'parent') return typeDeclOf(index, receiverType?.extends?.[0] ?? '')
    return undefined
  }
  if (!['property', 'method', 'staticMethod'].includes(descriptor.kind)) return undefined
  const key = JSON.stringify(descriptor)
  if (seen.has(key)) return undefined
  seen.add(key)
  if (descriptor.kind === 'property') {
    const receiver = forwardTargetType(index, receiverType, ownerType, descriptor.receiver, seen)
    if (receiver === undefined) return undefined
    return typeFromRef(index, propertyTypeOf(index, findProperty(index, receiver, descriptor.name)))
  }
  if (descriptor.kind === 'method') {
    const receiver = forwardTargetType(index, receiverType, ownerType, descriptor.receiver, seen)
    if (receiver === undefined) return undefined
    return typeFromRef(index, returnTypeOf(index, resolveMethod(index, receiver, descriptor.name)))
  }
  const scope = forwardTargetType(index, receiverType, ownerType, descriptor.scope, seen)
  if (scope === undefined) return undefined
  const method = resolveMethod(index, scope, descriptor.name, { staticCall: true })
  return typeFromRef(index, returnTypeOf(index, method))
}

/**
 * 解析一个调用（实例或静态）最终命中的方法声明。
 *
 * 先按真实声明 / `@mixin` / `@method` 查找；找不到时再沿
 * `__call` / `__callStatic` 的静态可确定转发继续解析目标类型。
 */
export function resolveMethod(index, type, name, options = {}, state = {}) {
  if (type === undefined || type === null) return undefined
  const staticCall = options.staticCall === true
  const seen = state.seen ?? new Set()
  const key = `${staticCall ? 'static' : 'instance'}:${String(type.fqn ?? '').toLowerCase()}:${String(name).toLowerCase()}`
  if (seen.has(key)) return undefined
  seen.add(key)
  const found = findMethod(index, type, name)
  if (found !== undefined) return found
  const magic = findMethod(index, type, staticCall ? '__callStatic' : '__call')
  const target = magic?.member?.forward?.target
  if (target === undefined) return undefined
  const nextType = forwardTargetType(index, type, magic.type, target)
  if (nextType === undefined) return undefined
  return resolveMethod(index, nextType, name, { staticCall: false }, { seen })
}

/** 在当前类型层级里找类常量（大小写敏感，先精确再忽略大小写）。 */
export function findClassConstant(index, type, name) {
  if (type === undefined || type === null || type.external === true) return undefined
  const hierarchy = hierarchyOf(index, type)
  for (const current of hierarchy) {
    const member = (current.members ?? []).find((entry) => entry.kind === 'const' && entry.name === name)
    if (member !== undefined) return { type: current, member }
  }
  const lower = name.toLowerCase()
  for (const current of hierarchy) {
    const member = (current.members ?? []).find((entry) => entry.kind === 'const' && entry.name.toLowerCase() === lower)
    if (member !== undefined) return { type: current, member }
  }
  return undefined
}

/** 枚举 case。 */
export function findEnumCase(index, type, name) {
  if (type === undefined || type === null || type.external === true) return undefined
  for (const current of hierarchyOf(index, type)) {
    const member = (current.members ?? []).find((entry) => entry.kind === 'enumCase' && entry.name === name)
    if (member !== undefined) return { type: current, member }
  }
  return undefined
}

/** 类常量或枚举 case（`Foo::X` 两种都可能是）。 */
export function findConstantOrCase(index, type, name) {
  return findClassConstant(index, type, name) ?? findEnumCase(index, type, name)
}

/** 在直接父类里找方法（`parent::m()`）。 */
export function findParentMethod(index, type, name) {
  for (const parent of type?.extends ?? []) {
    const decl = typeDeclOf(index, parent)
    if (decl === undefined) continue
    const found = findMethod(index, decl, name)
    if (found !== undefined) return found
  }
  return undefined
}

/** 类型里声明了同名方法的子类型（用于实现查询），返回 `{ type, member }[]`。 */
export function overridingMethods(index, ownerType, member) {
  const found = []
  const lower = member.name.toLowerCase()
  for (const fqn of subtypeClosureOf(index, ownerType.fqn)) {
    const type = typeDeclOf(index, fqn)
    if (type === undefined) continue
    if (type.kind === 'interface' || type.kind === 'trait') continue
    const override = (type.members ?? []).find((entry) => entry.kind === 'method' && entry.name.toLowerCase() === lower)
    if (override !== undefined) found.push({ type, member: override })
  }
  return found
}

/** 子类型 FQN 列表（避免与 types.mjs 的循环依赖，这里走索引映射）。 */
function subtypeClosureOf(index, fqn) {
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

/** 使用某个 trait 的类（trait 的「实现」）。 */
export function traitUsers(index, traitFqn) {
  return (index.maps.subtypesByFqn.get(String(traitFqn).toLowerCase()) ?? [])
    .map((fqn) => typeDeclOf(index, fqn))
    .filter((type) => type !== undefined)
}

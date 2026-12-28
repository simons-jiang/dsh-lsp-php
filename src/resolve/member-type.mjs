/**
 * 成员声明的返回/属性类型 → 类型引用。
 *
 * 从 scope.mjs 抽出来，供表达式类型推断和 `__call` 转发目标求值共用，
 * 避免 members.mjs 与 scope.mjs 互相导入。
 */

import { contextOfType } from './types.mjs'

/** 类型文本 + 解析它的上下文。 */
export function typeRef(text, context) {
  const cleaned = String(text ?? '').trim()
  if (cleaned === '' || cleaned.toLowerCase() === 'mixed') return undefined
  return { text: cleaned, context }
}

/** 已解析好的 FQN → 类型引用（加前导反斜杠，避免被当成命名空间相对名再展开一次）。 */
export function absoluteTypeRef(fqn, context) {
  const cleaned = String(fqn ?? '').trim()
  if (cleaned === '') return undefined
  return { text: `\\${cleaned.replace(/^\\+/, '')}`, context }
}

/** 原生返回类型是不是「容器」，此时 docblock 里的元素类型更具体。 */
function isContainerType(text) {
  return ['array', 'iterable', 'list', 'traversable'].includes(String(text).trim().toLowerCase())
}

/** 成员声明 → 返回类型引用。 */
export function returnTypeOf(index, entry) {
  if (entry === undefined) return undefined
  const member = entry.member
  const owner = entry.type
  const context = contextOfType(index, owner)
  const native = String(member.returnType ?? '').trim()
  const documented = String(member.docTypes?.return ?? '').trim()
  const lowerNative = native.toLowerCase()
  if (lowerNative === 'static' || lowerNative === 'self' || lowerNative === '$this') return absoluteTypeRef(owner.fqn, context)
  if (lowerNative === 'parent') return absoluteTypeRef(owner.extends?.[0] ?? '', context)
  // `array` + `@return Order[]`：元素类型在 docblock 里，优先用它。
  if (documented !== '' && (native === '' || isContainerType(native))) {
    const lower = documented.toLowerCase()
    if (lower === 'static' || lower === '$this' || lower === 'self') return absoluteTypeRef(owner.fqn, context)
    return typeRef(documented, context)
  }
  if (native !== '') return typeRef(native, context)
  if (documented !== '') return typeRef(documented, context)
  return undefined
}

/** 属性声明 → 类型引用。 */
export function propertyTypeOf(index, entry) {
  if (entry === undefined) return undefined
  const member = entry.member
  const context = contextOfType(index, entry.type)
  const native = String(member.type ?? '').trim()
  const documented = String(member.docTypes?.var ?? '').trim()
  if (documented !== '' && (native === '' || isContainerType(native))) return typeRef(documented, context)
  if (native !== '') {
    const lower = native.toLowerCase()
    if (lower === 'static' || lower === 'self') return absoluteTypeRef(entry.type.fqn, context)
    return typeRef(native, context)
  }
  return documented === '' ? undefined : typeRef(documented, context)
}

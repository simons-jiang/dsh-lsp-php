/**
 * 局部变量与表达式类型推断。
 *
 * PHP 是动态语言，这里只做「保守的可静态确定」的部分：参数类型、构造器提升、
 * 赋值右侧能看出来的类型（`new`、属性、方法返回值、函数返回值、字面量）、
 * foreach 的元素类型（靠 docblock 的 `Foo[]` / `array<Foo>`）。推断不出来时返回
 * undefined，让上层退回「只按名字」的保守行为，绝不猜成别的同名符号。
 */

import { contextOfType, elementTypeOf, resolveTypeCandidates, simpleTypeName } from './types.mjs'
import { findMethod, findProperty } from './members.mjs'
import { resolveFunction, resolveStaticScopeType } from './names.mjs'

/** 赋值类节点。 */
const ASSIGNMENT_TYPES = new Set(['assignment_expression', 'augmented_assignment_expression', 'reference_assignment_expression'])

/** 参数类节点。 */
const PARAMETER_TYPES = new Set(['simple_parameter', 'property_promotion_parameter', 'variadic_parameter'])

/** 字段子节点。 */
function fieldOf(node, name) {
  const child = node?.childForFieldName(name)
  return child === null || child === undefined ? undefined : child
}

/** 节点是否等于给定字段。 */
function isFieldOf(node, parent, fieldName) {
  const child = fieldOf(parent, fieldName)
  return child !== undefined && child.equals(node)
}

/** `$name` → `name`。 */
function variableNameOf(node) {
  return String(node?.text ?? '').replace(/^\$+/, '')
}

/** 两个 tree-sitter 节点是否同一个（包装对象不保证引用相等）。 */
function sameNode(left, right) {
  if (left === right) return true
  if (left === undefined || left === null || right === undefined || right === null) return false
  return left.equals(right)
}

/** 节点的最近函数作用域。 */
function functionScopeOf(node) {
  let current = node.parent
  while (current !== null) {
    if (current.type === 'function_definition'
      || current.type === 'method_declaration'
      || current.type === 'anonymous_function_creation_expression'
      || current.type === 'arrow_function') {
      return current
    }
    current = current.parent
  }
  return undefined
}

/** 是否是「声明位置」的变量；返回声明种类。 */
function definitionSiteOf(variable) {
  const parent = variable.parent
  if (parent === null) return undefined
  if (PARAMETER_TYPES.has(parent.type) && isFieldOf(variable, parent, 'name')) {
    return { kind: 'parameter', node: parent }
  }
  if (ASSIGNMENT_TYPES.has(parent.type) && isFieldOf(variable, parent, 'left')) {
    return { kind: 'assignment', node: parent }
  }
  if (parent.type === 'pair') {
    const foreach = parent.parent
    if (foreach?.type === 'foreach_statement') {
      const key = parent.namedChildren[0]
      return { kind: key !== undefined && key.equals(variable) ? 'foreachKey' : 'foreachValue', node: foreach, valueNode: parent }
    }
    return undefined
  }
  if (parent.type === 'foreach_statement') {
    // namedChildren[0] 是被遍历的集合，不是声明。
    if (parent.namedChildren[0]?.equals(variable) === true) return undefined
    return { kind: 'foreachValue', node: parent, valueNode: variable }
  }
  if (parent.type === 'catch_clause' && isFieldOf(variable, parent, 'name')) {
    return { kind: 'catch', node: parent }
  }
  if (parent.type === 'global_declaration') return { kind: 'global', node: parent }
  if (parent.type === 'static_variable_declaration') return { kind: 'static', node: parent }
  if (parent.type === 'list_literal' || parent.type === 'array_creation_expression') {
    let current = parent
    while (current !== null && current.type !== 'assignment_expression') current = current.parent
    if (current !== null && isFieldOf(parent, current, 'left')) {
      const index = parent.namedChildren.findIndex((child) => child.equals(variable))
      return { kind: 'destructure', node: current, index }
    }
  }
  return undefined
}

/**
 * 最近一次变量声明（赋值/参数/foreach/catch/global/static）。
 *
 * 只查当前函数作用域；闭包/箭头函数里找不到时向外层函数回退（`use ($x)` 与
 * 箭头函数的自动捕获都是这个语义）。
 *
 * @returns {{ kind: string, node: object, name: string, nameNode: object }|undefined}
 */
export function localDeclarationAt(context, node, name, position) {
  let scope = functionScopeOf(node)
  for (let depth = 0; depth < 4; depth += 1) {
    const scopeNode = scope ?? context.tree.rootNode
    let best
    for (const variable of scopeNode.descendantsOfType('variable_name')) {
      if (variableNameOf(variable) !== name) continue
      if (!sameNode(functionScopeOf(variable), scope)) continue
      if (variable.startPosition.row > position.line) continue
      if (variable.startPosition.row === position.line && variable.startPosition.column > position.character) continue
      const site = definitionSiteOf(variable)
      if (site === undefined) continue
      if (best === undefined || site.node.startPosition.row > best.site.node.startPosition.row) {
        best = { site, variable }
      }
    }
    if (best !== undefined) {
      return {
        kind: best.site.kind,
        node: best.site.node,
        valueNode: best.site.valueNode,
        index: best.site.index,
        name,
        nameNode: best.variable,
      }
    }
    if (scope === undefined) return undefined
    scope = functionScopeOf(scope)
  }
  return undefined
}

/** 类型文本 + 解析它的上下文。 */
function typeRef(text, context) {
  const cleaned = String(text ?? '').trim()
  if (cleaned === '' || cleaned.toLowerCase() === 'mixed') return undefined
  return { text: cleaned, context }
}

/** 已解析好的 FQN → 类型引用（加前导反斜杠，避免被当成命名空间相对名再展开一次）。 */
function absoluteTypeRef(fqn, context) {
  const cleaned = String(fqn ?? '').trim()
  if (cleaned === '') return undefined
  return { text: `\\${cleaned.replace(/^\\+/, '')}`, context }
}

/** 原生返回类型是不是「容器」，此时 docblock 里的元素类型更具体。 */
function isContainerType(text) {
  return ['array', 'iterable', 'list', 'traversable'].includes(String(text).trim().toLowerCase())
}

/** 成员声明 → 返回类型引用。 */
function returnTypeOf(index, entry) {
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
function propertyTypeOf(index, entry) {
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

/** 集合表达式 → 元素类型引用。 */
function elementTypeRefOf(index, context, collectionNode, position, depth) {
  const collection = inferExpressionType(index, context, collectionNode, position, depth + 1)
  if (collection === undefined) return undefined
  const element = elementTypeOf(collection.text)
  return element === '' ? undefined : typeRef(element, collection.context)
}

/** 变量声明 → 类型引用。 */
function inferDeclaredVariableType(index, context, declaration, position, depth) {
  switch (declaration.kind) {
    case 'parameter': {
      const native = String(fieldOf(declaration.node, 'type')?.text ?? '')
      if (native !== '') return typeRef(native, context)
      const method = functionScopeOf(declaration.node)
      const methodName = fieldOf(method, 'name')?.text ?? ''
      const owner = method === undefined ? undefined : context.typeByFqn(context.enclosingClassFqn(method))
      const member = (owner?.members ?? []).find((entry) => entry.kind === 'method' && entry.name.toLowerCase() === methodName.toLowerCase())
      const documented = member?.docTypes?.params?.[declaration.name] ?? ''
      return documented === '' ? undefined : typeRef(documented, context)
    }
    case 'assignment':
      return inferExpressionType(index, context, fieldOf(declaration.node, 'right'), position, depth + 1)
    case 'foreachValue':
      return elementTypeRefOf(index, context, declaration.node.namedChildren[0], position, depth)
    case 'foreachKey':
      return typeRef('int', context)
    case 'catch': {
      const types = declaration.node.namedChildren.find((child) => child.type === 'type_list')
      const first = types?.namedChildren.find((child) => child.type === 'named_type')
      return first === undefined ? undefined : typeRef(first.text, context)
    }
    case 'destructure': {
      const right = fieldOf(declaration.node, 'right')
      const collection = inferExpressionType(index, context, right, position, depth + 1)
      if (collection === undefined) return undefined
      const element = elementTypeOf(collection.text) || simpleTypeName(collection.text)
      return element === '' ? undefined : typeRef(element, collection.context)
    }
    default:
      return undefined
  }
}

/** 转义正则里的名字。 */
function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * `/** @var Type $name *\/` 形式的变量类型（模板文件里最常见的写法）。
 */
function docblockVariableType(context, node, name, position) {
  const scope = functionScopeOf(node) ?? context.tree.rootNode
  let best
  const pattern = new RegExp(`@var\\s+(\\S+)\\s+\\$${escapeRegExp(name)}\\b`)
  for (const comment of scope.descendantsOfType('comment')) {
    if (!comment.text.startsWith('/**')) continue
    if (comment.startPosition.row > position.line) continue
    const match = pattern.exec(comment.text)
    if (match === null) continue
    if (best === undefined || comment.startPosition.row > best.row) {
      best = { type: match[1], row: comment.startPosition.row }
    }
  }
  return best?.type
}

/** 变量 → 类型引用。 */
export function inferVariableType(index, context, variableNode, position, depth = 0) {
  const name = variableNameOf(variableNode)
  if (name === 'this') {
    const self = context.enclosingClassFqn(variableNode)
    return self === '' ? undefined : absoluteTypeRef(self, context)
  }
  const declaration = localDeclarationAt(context, variableNode, name, position)
  if (declaration !== undefined) {
    const declared = inferDeclaredVariableType(index, context, declaration, position, depth)
    if (declared !== undefined) return declared
  }
  const documented = docblockVariableType(context, variableNode, name, position)
  return documented === undefined ? undefined : typeRef(documented, context)
}

/**
 * 表达式 → 类型引用 `{ text, context }`。
 *
 * @param {object} index
 * @param {object} context - 表达式所在文件的上下文。
 * @param {object} expression - tree-sitter 节点。
 * @param {{ line: number, character: number }} position
 * @param {number} [depth]
 */
export function inferExpressionType(index, context, expression, position, depth = 0) {
  if (expression === undefined || expression === null || depth > 8) return undefined
  const node = expression

  if (node.type === 'variable_name') return inferVariableType(index, context, node, position, depth)
  if (node.type === 'parenthesized_expression') {
    return inferExpressionType(index, context, node.namedChildren[0], position, depth + 1)
  }
  if (ASSIGNMENT_TYPES.has(node.type)) {
    return inferExpressionType(index, context, fieldOf(node, 'right'), position, depth + 1)
  }
  if (node.type === 'clone_expression') {
    return inferExpressionType(index, context, node.namedChildren[0], position, depth + 1)
  }
  if (node.type === 'cast_expression') {
    const cast = fieldOf(node, 'type')?.text ?? ''
    const normalized = cast.replace(/^\(|\)$/g, '').trim()
    return normalized === '' ? undefined : typeRef(normalized, context)
  }
  if (node.type === 'object_creation_expression') {
    const target = node.namedChildren.find((child) => ['name', 'qualified_name', 'relative_name'].includes(child.type))
    if (target === undefined) return undefined
    const keyword = target.text.trim().toLowerCase()
    if (keyword === 'static' || keyword === 'self') {
      const self = context.enclosingClassFqn(node)
      return self === '' ? undefined : absoluteTypeRef(self, context)
    }
    return typeRef(target.text, context)
  }
  if (node.type === 'member_access_expression' || node.type === 'nullsafe_member_access_expression') {
    const receiver = inferExpressionType(index, context, fieldOf(node, 'object'), position, depth + 1)
    if (receiver === undefined) return undefined
    const name = fieldOf(node, 'name')?.text ?? ''
    for (const type of resolveTypeCandidates(index, receiver.context, receiver.text)) {
      const property = findProperty(index, type, name)
      if (property !== undefined) return propertyTypeOf(index, property)
    }
    return undefined
  }
  if (node.type === 'member_call_expression' || node.type === 'nullsafe_member_call_expression') {
    const receiver = inferExpressionType(index, context, fieldOf(node, 'object'), position, depth + 1)
    if (receiver === undefined) return undefined
    const name = fieldOf(node, 'name')?.text ?? ''
    for (const type of resolveTypeCandidates(index, receiver.context, receiver.text)) {
      const method = findMethod(index, type, name)
      const returned = returnTypeOf(index, method)
      if (returned !== undefined) return returned
    }
    return undefined
  }
  if (node.type === 'scoped_call_expression') {
    const scope = resolveStaticScopeType(index, context, fieldOf(node, 'scope'))
    if (scope === undefined) return undefined
    const name = fieldOf(node, 'name')?.text ?? ''
    const method = findMethod(index, scope.type, name)
    return returnTypeOf(index, method)
  }
  if (node.type === 'scoped_property_access_expression') {
    const scope = resolveStaticScopeType(index, context, fieldOf(node, 'scope'))
    if (scope === undefined) return undefined
    const name = variableNameOf(fieldOf(node, 'name'))
    const property = findProperty(index, scope.type, name)
    return propertyTypeOf(index, property)
  }
  if (node.type === 'class_constant_access_expression') {
    const scopeNode = node.namedChildren[0]
    const target = node.namedChildren[1]
    if (scopeNode === undefined || target === undefined) return undefined
    if (target.text.toLowerCase() === 'class') return typeRef(scopeNode.text, context)
    const scope = resolveStaticScopeType(index, context, scopeNode)
    if (scope === undefined) return undefined
    const constant = scope.type.members?.find((member) => (member.kind === 'const' || member.kind === 'enumCase') && member.name === target.text)
    if (constant === undefined) return undefined
    if (constant.kind === 'enumCase') return absoluteTypeRef(scope.type.fqn, contextOfType(index, scope.type))
    const native = String(constant.type ?? '').trim()
    return native === '' ? undefined : typeRef(native, contextOfType(index, scope.type))
  }
  if (node.type === 'function_call_expression') {
    const callee = fieldOf(node, 'function')
    if (callee === undefined || (!['name', 'qualified_name'].includes(callee.type))) return undefined
    const entry = resolveFunction(index, context, callee.text)
    if (entry === undefined) return undefined
    const returned = String(entry.member.returnType ?? '').trim()
    const documented = String(entry.member.docTypes?.return ?? '').trim()
    if (documented !== '' && (returned === '' || isContainerType(returned))) return typeRef(documented, context)
    return returned === '' ? undefined : typeRef(returned, context)
  }
  if (node.type === 'subscript_expression') {
    const base = inferExpressionType(index, context, node.namedChildren[0], position, depth + 1)
    if (base === undefined) return undefined
    const element = elementTypeOf(base.text)
    return element === '' ? undefined : typeRef(element, base.context)
  }
  if (node.type === 'conditional_expression') {
    return inferExpressionType(index, context, fieldOf(node, 'body'), position, depth + 1)
      ?? inferExpressionType(index, context, fieldOf(node, 'alternative'), position, depth + 1)
  }
  if (node.type === 'binary_expression' && fieldOf(node, 'operator')?.text === '??') {
    return inferExpressionType(index, context, fieldOf(node, 'left'), position, depth + 1)
      ?? inferExpressionType(index, context, fieldOf(node, 'right'), position, depth + 1)
  }
  if (node.type === 'string' || node.type === 'encapsed_string' || node.type === 'heredoc' || node.type === 'nowdoc') {
    return typeRef('string', context)
  }
  if (node.type === 'integer') return typeRef('int', context)
  if (node.type === 'float') return typeRef('float', context)
  if (node.type === 'array_creation_expression') return typeRef('array', context)
  if (node.type === 'anonymous_function_creation_expression' || node.type === 'arrow_function') {
    return typeRef('Closure', context)
  }
  if (node.type === 'name' || node.type === 'qualified_name' || node.type === 'relative_name') {
    return typeRef(node.text, context)
  }
  if (node.type === 'relative_scope') {
    const scope = resolveStaticScopeType(index, context, node)
    return scope === undefined ? undefined : absoluteTypeRef(scope.text, scope.context)
  }
  return undefined
}

/**
 * 表达式能确定出来的「类」候选（用于方法/属性调用的接收者）。
 *
 * @returns {object[]} 类型声明记录。
 */
export function receiverTypes(index, context, expression, position) {
  const receiver = inferExpressionType(index, context, expression, position)
  if (receiver === undefined) return []
  return resolveTypeCandidates(index, receiver.context, receiver.text)
}

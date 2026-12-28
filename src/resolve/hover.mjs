/**
 * 悬停：把光标处的声明渲染成 Markdown（签名 + 全限定名 + 位置 + docblock）。
 *
 * 与定义查询共用同一套目标解析，所以「能跳」和「能看到什么」永远一致。
 */

import { resolveTargets } from './resolve.mjs'
import { inferVariableType } from './scope.mjs'

const MAX_HOVER_CHARS = 4000

/** 字段子节点。 */
function fieldOf(node, name) {
  const child = node?.childForFieldName(name)
  return child === null || child === undefined ? undefined : child
}

/** 位置文本 `path:line`（1 基行号）。 */
function locationText(path, range) {
  return `${path}:${range.start.line + 1}`
}

/** 参数文本。 */
function parameterText(parameter) {
  const type = String(parameter.type ?? '').trim()
  const prefix = type === '' ? '' : `${type} `
  const variadic = parameter.variadic === true ? '...' : ''
  const reference = parameter.byRef === true ? '&' : ''
  const fallback = parameter.variadic === true || parameter.defaultText === undefined || parameter.defaultText === ''
    ? ''
    : ` = ${parameter.defaultText}`
  return `${prefix}${variadic}${reference}$${parameter.name}${fallback}`.trim()
}

/** 方法签名。 */
function methodSignature(member, owner) {
  const mods = (member.modifiers ?? []).join(' ')
  const prefix = mods === '' ? '' : `${mods} `
  const params = (member.params ?? []).map(parameterText).join(', ')
  const returnType = member.returnType === '' ? String(member.docTypes?.return ?? '') : member.returnType
  const returned = returnType === '' ? '' : `: ${returnType}`
  const body = member.abstract === true ? ';' : ''
  return `${prefix}function ${member.name}(${params})${returned}${body}`.replace(/\s+$/, '')
}

/** 属性签名。 */
function propertySignature(member) {
  const mods = (member.modifiers ?? []).join(' ')
  const prefix = mods === '' ? '' : `${mods} `
  const type = member.type === '' ? '' : `${member.type} `
  return `${prefix}${type}$${member.name}`.replace(/\s+$/, '')
}

/** 常量签名。 */
function constantSignature(member) {
  const mods = (member.modifiers ?? []).join(' ')
  const prefix = mods === '' ? '' : `${mods} `
  const type = member.type === '' ? '' : `${member.type} `
  const value = member.valueText === '' ? '' : ` = ${member.valueText}`
  return `${prefix}const ${type}${member.name}${value}`.replace(/\s+$/, '')
}

/** 枚举 case 签名。 */
function enumCaseSignature(member) {
  return `case ${member.name}${member.valueText === '' ? '' : ` = ${member.valueText}`}`
}

/** 类型签名。 */
function typeSignature(type) {
  const mods = (type.modifiers ?? []).join(' ')
  const prefix = mods === '' ? '' : `${mods} `
  const keyword = type.kind === 'enum' && type.enumBackingType !== ''
    ? `enum ${type.name}: ${type.enumBackingType}`
    : `${type.kind} ${type.name}`
  const parts = [`${prefix}${keyword}`]
  if ((type.extends ?? []).length > 0) parts.push(`extends ${type.extends.join(', ')}`)
  if ((type.implements ?? []).length > 0) parts.push(`implements ${type.implements.join(', ')}`)
  if ((type.traits ?? []).length > 0) parts.push(`use ${type.traits.join(', ')}`)
  return parts.join(' ')
}

/** 组装 Markdown。 */
function markdown(code, detail, doc) {
  const parts = [`\`\`\`php\n${code}\n\`\`\``]
  if (detail !== '') parts.push(detail)
  if (doc !== '' && doc !== undefined) parts.push(doc)
  const value = parts.join('\n\n')
  return value.length > MAX_HOVER_CHARS ? `${value.slice(0, MAX_HOVER_CHARS)}…` : value
}

/** 成员目标 → Markdown。 */
function renderMember(index, target) {
  const owner = target.type
  const member = target.member
  if (member.kind === 'method') {
    return markdown(methodSignature(member, owner), `${owner.fqn}::${member.name}\n${locationText(owner.path, member.nameRange)}`, member.doc)
  }
  if (member.kind === 'property') {
    return markdown(
      propertySignature(member),
      `${owner.fqn}::$${member.name}\n${locationText(owner.path, member.nameRange)}`,
      member.doc,
    )
  }
  if (member.kind === 'enumCase') {
    return markdown(
      enumCaseSignature(member),
      `${owner.fqn}::${member.name}\n${locationText(owner.path, member.nameRange)}`,
      member.doc,
    )
  }
  return markdown(
    constantSignature(member),
    `${owner.fqn}::${member.name}\n${locationText(owner.path, member.nameRange)}`,
    member.doc,
  )
}

/** 类型目标 → Markdown。 */
function renderType(type) {
  return markdown(
    typeSignature(type),
    `${type.fqn}\n${locationText(type.path, type.nameRange)}`,
    type.doc,
  )
}

/** 函数目标 → Markdown。 */
function renderFunction(fn) {
  const params = (fn.params ?? []).map(parameterText).join(', ')
  const returned = fn.returnType === '' ? '' : `: ${fn.returnType}`
  return markdown(
    `function ${fn.name}(${params})${returned}`,
    `${fn.fqn}\n${locationText(fn.path, fn.nameRange)}`,
    fn.doc,
  )
}

/** 全局常量目标 → Markdown。 */
function renderGlobalConstant(entry) {
  const member = entry.member
  const code = member.kind === 'define'
    ? `define('${member.name}', ...)`
    : `const ${member.name}${member.valueText === '' ? '' : ` = ${member.valueText}`}`
  return markdown(code, `${member.fqn}\n${locationText(entry.path, member.nameRange)}`, member.doc ?? '')
}

/** 局部变量 / 参数 → Markdown。 */
function renderLocal(index, context, symbol, position, target) {
  const name = target.name ?? symbol.name
  const node = symbol.node
  const parent = node?.parent
  let declaredType = ''
  if (parent?.type === 'simple_parameter' || parent?.type === 'property_promotion_parameter' || parent?.type === 'variadic_parameter') {
    declaredType = fieldOf(parent, 'type')?.text ?? ''
  }
  const inferred = declaredType === '' && node?.type === 'variable_name'
    ? inferVariableType(index, context, node, position)
    : undefined
  const type = declaredType !== '' ? declaredType : inferred?.text ?? ''
  const code = type === '' ? `$${name}` : `$${name}: ${type}`
  return markdown(code, '', '')
}

/** 内建函数 → Markdown。 */
function renderBuiltin(name) {
  return markdown(`${name}()`, 'PHP builtin function (no source to navigate)', '')
}

/**
 * 计算光标处的悬停内容。
 *
 * @returns {{ contents: { kind: 'markdown', value: string }, range: object }|undefined}
 */
export function hoverAt(index, context, symbol, position) {
  if (symbol === undefined) return undefined
  const targets = resolveTargets(index, context, symbol, position)
  const target = targets[0]
  if (target === undefined) return undefined
  let value
  if (target.kind === 'builtin') value = renderBuiltin(target.name ?? symbol.name)
  else if (target.kind === 'type') value = renderType(target.type)
  else if (target.kind === 'member') value = renderMember(index, target)
  else if (target.kind === 'function') value = renderFunction(target.fn)
  else if (target.kind === 'constGlobal') value = renderGlobalConstant(target.entry)
  else value = renderLocal(index, context, symbol, position, target)
  return {
    contents: { kind: 'markdown', value },
    range: {
      start: { line: symbol.node.startPosition.row, character: symbol.node.startPosition.column },
      end: { line: symbol.node.endPosition.row, character: symbol.node.endPosition.column },
    },
  }
}


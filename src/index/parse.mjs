/**
 * tree-sitter PHP 解析与声明抽取。
 *
 * 生产的是「文件记录」：命名空间、use、类/接口/Trait/枚举及其成员、函数、常量，
 * 以及该文件出现过的标识符集合（引用查询的候选文件过滤）。
 *
 * 位置直接用 tree-sitter 的 `startPosition`/`endPosition`：grammar 的列单位就是
 * UTF-16 code unit（与 LSP 的 `character` 一致），中文与 emoji 都不需要换算。
 */

import { readFile } from 'node:fs/promises'
import { Parser, Language } from 'web-tree-sitter'

/** 语言 id，用于 LSP 文档同步。 */
export const PHP_LANGUAGE_ID = 'php'

/** 有「类语义」的节点：类/接口/Trait/枚举。 */
export const CLASS_NODE_TYPES = new Set([
  'class_declaration',
  'interface_declaration',
  'trait_declaration',
  'enum_declaration',
])

/** 节点类型 → 声明 kind。 */
const CLASS_KIND_OF = {
  class_declaration: 'class',
  interface_declaration: 'interface',
  trait_declaration: 'trait',
  enum_declaration: 'enum',
}

/** 修饰符节点（都是无名 token，需要按子节点类型认）。 */
const MODIFIER_TYPES = new Set([
  'visibility_modifier',
  'static_modifier',
  'abstract_modifier',
  'final_modifier',
  'readonly_modifier',
  'var_modifier',
])

/** 文档注释最长的保存长度，避免超长 docblock 把索引撑大。 */
const MAX_DOC_CHARS = 1200

let parser
let parserPromise

/** 初始化 wasm 解析器（只做一次）。 */
async function parserInstance() {
  if (parser !== undefined) return parser
  if (parserPromise === undefined) {
    parserPromise = (async () => {
      await Parser.init()
      const wasm = new URL('../../vendor/tree-sitter-php.wasm', import.meta.url)
      const language = await Language.load(await readFile(wasm))
      const instance = new Parser()
      instance.setLanguage(language)
      parser = instance
      return instance
    })()
  }
  return parserPromise
}

/** 预热解析器；同步 API 必须先调用。 */
export async function ensureParser() {
  await parserInstance()
}

/**
 * 解析源码；解析器已预热时可用。
 *
 * @param {string} text
 * @param {object} [oldTree] - 上一次的语法树，用于增量解析（编辑后约 60× 提速）。
 */
export function parseSourceSync(text, oldTree) {
  if (parser === undefined) throw new Error('parser is not initialized; call ensureParser() first')
  return oldTree === undefined ? parser.parse(text) : parser.parse(text, oldTree)
}

/** 异步解析（首次会加载 wasm）。 */
export async function parseSource(text, oldTree) {
  await ensureParser()
  return parseSourceSync(text, oldTree)
}

/** `{row,column}` → LSP `{line,character}`。 */
export function pointOf(position) {
  return { line: position.row, character: position.column }
}

/** 节点范围 → LSP Range。 */
export function rangeOf(node) {
  return { start: pointOf(node.startPosition), end: pointOf(node.endPosition) }
}

/** 取字段子节点，没有则 undefined。 */
function field(node, name) {
  const child = node.childForFieldName(name)
  return child === null ? undefined : child
}

/** 按类型取第一个直接子节点。 */
function childOfType(node, type) {
  return node.namedChildren.find((child) => child.type === type)
}

/** 文档注释 → 去星号后的纯文本。 */
export function cleanDocblock(raw) {
  if (typeof raw !== 'string' || !raw.startsWith('/**')) return ''
  const body = raw.replace(/^\/\*\*/, '').replace(/\*\/$/, '')
  return body
    .split('\n')
    .map((line) => line.replace(/^\s*\*\s?/, '').trimEnd())
    .join('\n')
    .trim()
}

/**
 * 声明前面的 docblock。
 *
 * 规则（实测）：必须是上一行的 `/**` 注释、注释前没有别的代码（排除尾随注释）；
 * `#[Attr]` 是声明自己的子节点，不挡路。`public $a, $b;` 共享同一个 docblock。
 */
function docblockOf(node, lines) {
  let sibling = node.previousNamedSibling
  while (sibling !== null) {
    if (sibling.type !== 'comment') return ''
    if (sibling.endPosition.row >= node.startPosition.row) return ''
    if (!sibling.text.startsWith('/**')) return ''
    const line = lines[sibling.startPosition.row] ?? ''
    if (line.slice(0, sibling.startPosition.column).trim() !== '') return ''
    return cleanDocblock(sibling.text)
  }
  return ''
}

/** 从 docblock 里取 `@param` / `@return` / `@var` 的类型。 */
function docTypesOf(text) {
  const params = {}
  let returnType = ''
  let varType = ''
  if (text === '') return { params, return: returnType, var: varType }
  for (const line of text.split('\n')) {
    const standard = /@param\s+(\S+)\s+(?:&\s*)?(?:\.\.\.)?\$(\w+)/.exec(line)
    if (standard !== null) {
      params[standard[2]] = standard[1]
      continue
    }
    const reversed = /@param\s+\$(\w+)\s+(\S+)/.exec(line)
    if (reversed !== null) {
      params[reversed[1]] = reversed[2]
      continue
    }
    const returned = /@return\s+(\S+)/.exec(line)
    if (returned !== null && returnType === '') returnType = returned[1]
    const variable = /@var\s+(\S+)/.exec(line)
    if (variable !== null && varType === '') varType = variable[1]
  }
  return { params, return: returnType, var: varType }
}

/** 按顶层逗号切分 docblock 里的参数列表（忽略泛型/数组/默认值里的逗号）。 */
function splitDocParameters(text) {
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
      } else if (character === quote) {
        quote = ''
      }
      continue
    }
    if (character === '"' || character === "'") {
      quote = character
      current += character
      continue
    }
    if ('<[({'.includes(character)) depth += 1
    else if ('>])}'.includes(character)) depth = Math.max(0, depth - 1)
    if (character === ',' && depth === 0) {
      if (current.trim() !== '') parts.push(current.trim())
      current = ''
      continue
    }
    current += character
  }
  if (current.trim() !== '') parts.push(current.trim())
  return parts
}

/** `@method` 参数文本 → 轻量参数记录（只为悬停/返回类型服务，不参与语法推断）。 */
function docParametersOf(text) {
  const params = []
  for (const part of splitDocParameters(text)) {
    const match = /\$(\w+)/.exec(part)
    if (match === null) continue
    const name = match[1]
    const prefix = part.slice(0, match.index)
    const suffix = part.slice(match.index + match[0].length)
    const variadic = /\.\.\.\s*$/.test(prefix)
    const byRef = /&\s*$/.test(prefix.replace(/\.\.\.\s*$/, ''))
    const type = prefix.replace(/(?:&|\.\.\.)\s*$/, '').replace(/&\s*$/, '').trim()
    const equals = suffix.indexOf('=')
    const defaultText = equals === -1 ? '' : suffix.slice(equals + 1).trim().slice(0, 80)
    params.push({
      name,
      type,
      docType: type,
      variadic,
      byRef,
      promoted: false,
      defaultText,
    })
  }
  return params
}

/** 找到与 `(` 配对的 `)`，跳过字符串与嵌套括号。 */
function closingParenthesis(text, open) {
  let depth = 0
  let quote = ''
  for (let index = open; index < text.length; index += 1) {
    const character = text[index]
    if (quote !== '') {
      if (character === '\\') index += 1
      else if (character === quote) quote = ''
      continue
    }
    if (character === '"' || character === "'") {
      quote = character
      continue
    }
    if (character === '(') depth += 1
    else if (character === ')') {
      depth -= 1
      if (depth === 0) return index
    }
  }
  return -1
}

/**
 * 解析 `@method [static] [ReturnType] name(params) [description]`。
 *
 * 不做完整 PHPDoc 类型语法解析：只提取方法名、可显示的返回类型、参数与说明。
 * 条件返回类型（`@method (T is X ? A : B) f()`）里的括号会被跳过，仍能找到 f。
 */
function docMethodOf(line) {
  let rest = line.replace(/^@method\s+/i, '').trim()
  if (rest === '') return undefined
  const modifiers = []
  if (/^static\s+/i.test(rest)) {
    modifiers.push('static')
    rest = rest.replace(/^static\s+/i, '')
  }
  const pattern = /([A-Za-z_][A-Za-z0-9_]*)\s*\(/g
  let match
  while ((match = pattern.exec(rest)) !== null) {
    const open = rest.indexOf('(', match.index + match[0].length - 1)
    const close = closingParenthesis(rest, open)
    if (close === -1) continue
    const tail = rest.slice(close + 1).trim()
    // `callable(string): void f()` 的 `callable(` 不是方法名。
    if (tail.startsWith(':')) continue
    const name = match[1]
    const returnType = rest.slice(0, match.index).trim()
    const params = docParametersOf(rest.slice(open + 1, close))
    return {
      kind: 'method',
      name,
      params,
      doc: tail,
      docTypes: { params: {}, return: returnType, var: '' },
      modifiers,
      returnType: '',
      abstract: true,
      virtual: true,
    }
  }
  return undefined
}

/** 解析 `@property[-read|-write] [Type] $name [description]`。 */
function docPropertyOf(line) {
  const match = /^@property(?:-(?:read|write))?\s+(.+)$/i.exec(line)
  if (match === null) return undefined
  const body = match[1]
  const variable = /\$(\w+)/.exec(body)
  if (variable === null) return undefined
  const type = body.slice(0, variable.index).trim()
  return {
    kind: 'property',
    name: variable[1],
    type,
    doc: body.slice(variable.index + variable[0].length).trim(),
    docTypes: { params: {}, return: '', var: type },
    modifiers: [],
    promoted: false,
    virtual: true,
  }
}

/** 类 docblock 里的 `@mixin` / `@method` / `@property*` 标签。 */
function classDocTagsOf(text) {
  const mixins = []
  const docMethods = []
  const docProperties = []
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim()
    if (line.startsWith('@mixin')) {
      const match = /^@mixin\s+(\S+)/i.exec(line)
      if (match !== null && !mixins.includes(match[1])) mixins.push(match[1])
      continue
    }
    if (line.startsWith('@method')) {
      const member = docMethodOf(line)
      if (member !== undefined) docMethods.push(member)
      continue
    }
    if (/^@property(?:-(?:read|write))?\s/i.test(line)) {
      const member = docPropertyOf(line)
      if (member !== undefined) docProperties.push(member)
    }
  }
  return { mixins, docMethods, docProperties }
}

/** docblock → `{ doc, docTypes }`。 */
function docInfoOf(node, lines) {
  const doc = docblockOf(node, lines)
  if (doc === '') return { doc: '', docTypes: { params: {}, return: '', var: '' } }
  return { doc: doc.length > MAX_DOC_CHARS ? doc.slice(0, MAX_DOC_CHARS) : doc, docTypes: docTypesOf(doc) }
}

/** 去掉外层括号表达式。 */
function unwrapExpression(node) {
  let current = node
  while (current !== undefined && current !== null && current.type === 'parenthesized_expression') {
    current = current.namedChildren[0]
  }
  return current
}

/** 调用参数 → 实际表达式节点。 */
function callArgumentsOf(callNode) {
  const argumentsNode = field(callNode, 'arguments')
  if (argumentsNode === undefined) return []
  const result = []
  for (const argument of argumentsNode.namedChildren) {
    if (argument.type !== 'argument') continue
    const expression = argument.namedChildren[0]
    if (expression !== undefined) result.push(expression)
  }
  return result
}

/** 数组字面量的按序元素表达式。 */
function arrayElementsOf(node) {
  const expression = unwrapExpression(node)
  if (expression === undefined || expression.type !== 'array_creation_expression') return []
  const result = []
  for (const element of expression.namedChildren) {
    if (element.type !== 'array_element_initializer') continue
    const value = element.namedChildren[0]
    if (value !== undefined) result.push(value)
  }
  return result
}

/**
 * 魔术方法转发目标的轻量描述符（可 JSON 落盘，查询时再解析成类型）。
 *
 * 只描述表达式形状：`{kind:'this'}`、`{kind:'property',receiver,name}`、
 * `{kind:'method',receiver,name}` 等；不会保存语法树或源码。
 */
function forwardDescriptorOfExpression(node, env) {
  const expression = unwrapExpression(node)
  if (expression === undefined || expression === null) return undefined
  if (expression.type === 'variable_name') {
    const name = variableNameOf(expression)
    if (name === 'this') return { kind: 'this' }
    return env.get(name)
  }
  if (expression.type === 'object_creation_expression') {
    const target = expression.namedChildren.find(child => ['name', 'qualified_name', 'relative_name'].includes(child.type))
    if (target === undefined) return undefined
    const text = target.text.trim()
    const lower = text.toLowerCase()
    if (lower === 'static' || lower === 'self') return { kind: 'this' }
    return { kind: 'type', name: text }
  }
  if (expression.type === 'member_call_expression' || expression.type === 'nullsafe_member_call_expression') {
    const receiver = forwardDescriptorOfExpression(field(expression, 'object'), env)
    const nameNode = field(expression, 'name')
    if (receiver === undefined || nameNode === undefined || nameNode.type !== 'name') return undefined
    return { kind: 'method', receiver, name: nameNode.text }
  }
  if (expression.type === 'member_access_expression' || expression.type === 'nullsafe_member_access_expression') {
    const receiver = forwardDescriptorOfExpression(field(expression, 'object'), env)
    const nameNode = field(expression, 'name')
    if (receiver === undefined || nameNode === undefined || nameNode.type !== 'name') return undefined
    return { kind: 'property', receiver, name: nameNode.text }
  }
  if (expression.type === 'scoped_call_expression') {
    const scopeNode = field(expression, 'scope')
    const nameNode = field(expression, 'name')
    if (scopeNode === undefined || nameNode === undefined || nameNode.type !== 'name') return undefined
    const text = scopeNode.text.trim()
    const lower = text.toLowerCase()
    const scope = lower === 'self' || lower === 'static' || lower === 'parent'
      ? { kind: 'scope', name: lower }
      : { kind: 'type', name: text }
    return { kind: 'staticMethod', scope, name: nameNode.text }
  }
  return undefined
}

/** 当前表达式是否就是魔术方法第一个参数（动态方法名）。 */
function isDynamicMethodVariable(node, methodParam) {
  const expression = unwrapExpression(node)
  return expression?.type === 'variable_name' && variableNameOf(expression) === methodParam
}

/**
 * 常见转发帮助函数：`forwardCallTo($target, $method, $args)`、
 * `call_user_func_array([$target, $method], $args)` 等。
 */
function forwardedTargetFromArguments(args, env, methodParam) {
  const methodIndex = args.findIndex(argument => isDynamicMethodVariable(argument, methodParam))
  if (methodIndex <= 0) return undefined
  return forwardDescriptorOfExpression(args[0], env)
}

/** 从 return 表达式提取「动态方法被转发到的目标表达式」。 */
function forwardTargetOfExpression(node, env, methodParam) {
  const expression = unwrapExpression(node)
  if (expression === undefined || expression === null) return undefined
  if (expression.type === 'member_call_expression' || expression.type === 'nullsafe_member_call_expression') {
    const nameNode = field(expression, 'name')
    if (nameNode !== undefined && isDynamicMethodVariable(nameNode, methodParam)) {
      return forwardDescriptorOfExpression(field(expression, 'object'), env)
    }
    const args = callArgumentsOf(expression)
    const fromArgs = forwardedTargetFromArguments(args, env, methodParam)
    if (fromArgs !== undefined) return fromArgs
  }
  if (expression.type === 'function_call_expression') {
    const callee = field(expression, 'function')
    const calleeName = String(callee?.text ?? '').replace(/^\\+/, '').toLowerCase()
    const args = callArgumentsOf(expression)
    if (calleeName === 'call_user_func_array' || calleeName === 'call_user_func') {
      const elements = arrayElementsOf(args[0])
      if (elements.length >= 2 && isDynamicMethodVariable(elements[1], methodParam)) {
        return forwardDescriptorOfExpression(elements[0], env)
      }
    }
    const fromArgs = forwardedTargetFromArguments(args, env, methodParam)
    if (fromArgs !== undefined) return fromArgs
  }
  return undefined
}

/**
 * `__call` / `__callStatic` 的方法体 → `{ target: descriptor }`。
 * 只识别静态可确定的显式转发（直接 `$target->$method()`、数组回调、常见 helper），
 * 不执行 PHP，也不尝试解析任意运行时逻辑。
 */
function forwardDescriptorOf(node, params) {
  const methodName = field(node, 'name')?.text.toLowerCase() ?? ''
  if (methodName !== '__call' && methodName !== '__callstatic') return undefined
  const methodParam = params[0]?.name
  const body = field(node, 'body')
  if (methodParam === undefined || methodParam === '' || body === undefined) return undefined
  const env = new Map()
  for (const assignment of body.descendantsOfType('assignment_expression')) {
    const left = field(assignment, 'left')
    const right = field(assignment, 'right')
    if (left === undefined || left.type !== 'variable_name') continue
    const name = variableNameOf(left)
    const descriptor = forwardDescriptorOfExpression(right, env)
    if (descriptor === undefined) env.delete(name)
    else env.set(name, descriptor)
  }
  for (const returned of body.descendantsOfType('return_statement')) {
    const value = returned.namedChildren[0]
    const target = forwardTargetOfExpression(value, env, methodParam)
    if (target !== undefined) return { target }
  }
  return undefined
}

/** 声明上的修饰符文本（`public` / `static` / `abstract` ...）。 */
function modifiersOf(node) {
  const result = []
  for (const child of node.namedChildren) {
    if (MODIFIER_TYPES.has(child.type)) result.push(child.text.trim())
  }
  return result
}

/** 取节点文本，压缩空白并去掉前导反斜杠。 */
function normalizeFqn(text) {
  return String(text ?? '').replace(/^\s*\\+/, '').replace(/\s+/g, '').trim()
}

/** 取名字最后一段。 */
function lastSegment(text) {
  const segments = normalizeFqn(text).split('\\')
  return segments[segments.length - 1] ?? ''
}

/** `$name` → `name`。 */
function variableNameOf(node) {
  return String(node?.text ?? '').replace(/^\$+/, '')
}

/** 取类型节点文本（可空、联合、交集都原样保留）。 */
function typeTextOf(node) {
  if (node === undefined) return ''
  return node.text.replace(/\s+/g, ' ').trim()
}

/** 节点是否在某个祖先类型里。 */
function hasAncestorOfType(node, types) {
  let current = node.parent
  while (current !== null) {
    if (types.has(current.type)) return current
    current = current.parent
  }
  return undefined
}

/** 解析声明所在的命名空间（支持一个文件里的多个 namespace 块）。 */
function namespaceAt(node, fallback) {
  let current = node
  while (current !== null) {
    if (current.type === 'namespace_definition') {
      return normalizeFqn(field(current, 'name')?.text ?? '')
    }
    current = current.parent
  }
  return fallback
}

/**
 * 收集 `use` 导入。
 *
 * @returns {{ classes: object[], functions: object[], consts: object[] }}
 */
function collectUses(root) {
  const classes = []
  const functions = []
  const consts = []
  const push = (kind, fqn, alias) => {
    const entry = { fqn, alias: alias === '' ? lastSegment(fqn) : alias }
    if (kind === 'function') functions.push(entry)
    else if (kind === 'const') consts.push(entry)
    else classes.push(entry)
  }
  for (const declaration of root.descendantsOfType('namespace_use_declaration')) {
    const declarationType = field(declaration, 'type')?.text ?? ''
    for (const clause of declaration.namedChildren) {
      if (clause.type === 'namespace_use_clause') {
        const target = clause.namedChildren.find((child) => child.type === 'qualified_name' || child.type === 'name')
        if (target === undefined) continue
        const fqn = normalizeFqn(target.text)
        if (fqn === '') continue
        const type = field(clause, 'type')?.text ?? declarationType
        push(type, fqn, field(clause, 'alias')?.text ?? '')
        continue
      }
      if (clause.type !== 'namespace_name') continue
      // 分组 use：`use Foo\{A, B as C};`
      const prefix = normalizeFqn(clause.text)
      const group = field(declaration, 'body')
      if (group === undefined) continue
      for (const entry of group.namedChildren) {
        // 这个 grammar 版本里分组 use 的子句也叫 `namespace_use_clause`。
        if (entry.type !== 'namespace_use_clause' && entry.type !== 'namespace_use_group_clause') continue
        const target = entry.namedChildren.find((child) => child.type === 'namespace_name' || child.type === 'name')
        if (target === undefined) continue
        const fqn = normalizeFqn(`${prefix}\\${target.text}`)
        if (fqn === '') continue
        const type = field(entry, 'type')?.text ?? declarationType
        push(type, fqn, field(entry, 'alias')?.text ?? '')
      }
    }
  }
  return { classes, functions, consts }
}

/** 用文件的 namespace + 类 use 表展开一个类名（与 `types.mjs` 的规则一致）。 */
function expandClassName(namespace, classUses, text) {
  const name = normalizeFqn(text)
  if (name === '') return ''
  if (text.trim().startsWith('\\')) return name
  const segments = name.split('\\')
  const alias = classUses.get(segments[0].toLowerCase())
  if (alias !== undefined) return [alias, ...segments.slice(1)].join('\\')
  return namespace === '' ? name : `${namespace}\\${name}`
}

/** 参数节点 → 成员参数记录。 */
function parameterOf(node, docParams) {
  const typeNode = field(node, 'type')
  const nameNode = field(node, 'name') ?? node.namedChildren.find((child) => child.type === 'variable_name')
  const name = variableNameOf(nameNode)
  if (name === '') return undefined
  return {
    name,
    nameRange: nameNode === undefined ? undefined : rangeOf(nameNode),
    type: typeTextOf(typeNode),
    docType: docParams[name] ?? '',
    variadic: node.type === 'variadic_parameter',
    byRef: field(node, 'reference_modifier') !== undefined,
    promoted: node.type === 'property_promotion_parameter',
    defaultText: typeTextOf(field(node, 'default_value')).slice(0, 80),
  }
}

/** 方法声明 → 成员记录。 */
function methodMemberOf(node, lines) {
  const nameNode = field(node, 'name')
  if (nameNode === undefined) return undefined
  const info = docInfoOf(node, lines)
  const parameters = field(node, 'parameters')
  const params = []
  for (const parameter of parameters?.namedChildren ?? []) {
    if (!['simple_parameter', 'property_promotion_parameter', 'variadic_parameter'].includes(parameter.type)) continue
    const record = parameterOf(parameter, info.docTypes.params)
    if (record !== undefined) params.push(record)
  }
  const member = {
    kind: 'method',
    name: nameNode.text,
    nameRange: rangeOf(nameNode),
    range: rangeOf(node),
    doc: info.doc,
    docTypes: info.docTypes,
    modifiers: modifiersOf(node),
    params,
    returnType: typeTextOf(field(node, 'return_type')),
    abstract: field(node, 'body') === undefined,
  }
  const forward = forwardDescriptorOf(node, params)
  if (forward !== undefined) member.forward = forward
  return member
}

/** 属性声明 → 每个 property_element 一个成员记录。 */
function propertyMembersOf(node, lines) {
  const info = docInfoOf(node, lines)
  const type = typeTextOf(field(node, 'type'))
  const modifiers = modifiersOf(node)
  const members = []
  for (const element of node.namedChildren) {
    if (element.type !== 'property_element') continue
    const nameNode = field(element, 'name') ?? element.namedChildren.find((child) => child.type === 'variable_name')
    const name = variableNameOf(nameNode)
    if (name === '') continue
    members.push({
      kind: 'property',
      name,
      nameRange: rangeOf(nameNode),
      range: rangeOf(node),
      doc: info.doc,
      docTypes: info.docTypes,
      modifiers,
      type,
      promoted: false,
    })
  }
  return members
}

/** 常量声明 → 每个 const_element 一个成员记录。 */
function constMembersOf(node, lines) {
  const info = docInfoOf(node, lines)
  const type = typeTextOf(field(node, 'type'))
  const modifiers = modifiersOf(node)
  const members = []
  for (const element of node.namedChildren) {
    if (element.type !== 'const_element') continue
    const nameNode = element.namedChildren.find((child) => child.type === 'name')
    if (nameNode === undefined) continue
    const valueNode = [...element.namedChildren].reverse().find((child) => child !== nameNode)
    members.push({
      kind: 'const',
      name: nameNode.text,
      nameRange: rangeOf(nameNode),
      range: rangeOf(node),
      doc: info.doc,
      modifiers,
      type,
      valueText: typeTextOf(valueNode).slice(0, 120),
    })
  }
  return members
}

/** 枚举 case → 成员记录。 */
function enumCaseOf(node, lines) {
  const nameNode = field(node, 'name')
  if (nameNode === undefined) return undefined
  const info = docInfoOf(node, lines)
  const valueNode = field(node, 'value')
  return {
    kind: 'enumCase',
    name: nameNode.text,
    nameRange: rangeOf(nameNode),
    range: rangeOf(node),
    doc: info.doc,
    valueText: typeTextOf(valueNode).slice(0, 120),
  }
}

/** Trait 使用（类体里的 `use T;`）。 */
function traitUseOf(node, namespace, classUses) {
  const traits = []
  for (const child of node.namedChildren) {
    if (child.type !== 'name' && child.type !== 'qualified_name' && child.type !== 'relative_name') continue
    const fqn = expandClassName(namespace, classUses, child.text)
    if (fqn !== '') traits.push(fqn)
  }
  return traits
}

/** 类体 → 成员与 traits。 */
function collectMembers(body, type, namespace, classUses, lines) {
  for (const child of body.namedChildren) {
    if (child.type === 'method_declaration') {
      const member = methodMemberOf(child, lines)
      if (member === undefined) continue
      type.members.push(member)
      // 构造器提升的属性：成员表里也放一份，`$this->foo` 才能跳到声明。
      for (const parameter of member.params) {
        if (parameter.promoted !== true) continue
        type.members.push({
          kind: 'property',
          name: parameter.name,
          nameRange: parameter.nameRange,
          range: member.range,
          doc: member.doc,
          docTypes: { params: {}, return: '', var: parameter.type },
          modifiers: member.modifiers,
          type: parameter.type,
          promoted: true,
        })
      }
      continue
    }
    if (child.type === 'property_declaration') {
      type.members.push(...propertyMembersOf(child, lines))
      continue
    }
    if (child.type === 'const_declaration') {
      type.members.push(...constMembersOf(child, lines))
      continue
    }
    if (child.type === 'enum_case') {
      const member = enumCaseOf(child, lines)
      if (member !== undefined) type.members.push(member)
      continue
    }
    if (child.type === 'use_declaration') {
      for (const fqn of traitUseOf(child, namespace, classUses)) {
        if (!type.traits.includes(fqn)) type.traits.push(fqn)
      }
    }
  }
}

/** 类名节点（去掉匿名类）。 */
function collectClasses(root, fileNamespace, classUses, lines) {
  const classes = []
  for (const node of root.descendantsOfType([...CLASS_NODE_TYPES])) {
    const nameNode = field(node, 'name')
    if (nameNode === undefined) continue
    const kind = CLASS_KIND_OF[node.type]
    const namespace = namespaceAt(node, fileNamespace)
    const name = nameNode.text
    const fqn = namespace === '' ? name : `${namespace}\\${name}`
    const type = {
      kind,
      name,
      fqn,
      range: rangeOf(node),
      nameRange: rangeOf(nameNode),
      doc: '',
      docTypes: { params: {}, return: '', var: '' },
      modifiers: modifiersOf(node),
      extends: [],
      implements: [],
      traits: [],
      mixins: [],
      docMethods: [],
      docProperties: [],
      members: [],
      enumBackingType: '',
    }
    const info = docInfoOf(node, lines)
    type.doc = info.doc
    type.docTypes = info.docTypes
    const tags = classDocTagsOf(info.doc)
    type.mixins = tags.mixins
    type.docMethods = tags.docMethods.map(member => ({
      ...member,
      nameRange: type.nameRange,
      range: type.range,
    }))
    type.docProperties = tags.docProperties.map(member => ({
      ...member,
      nameRange: type.nameRange,
      range: type.range,
    }))
    const base = childOfType(node, 'base_clause')
    if (base !== undefined) {
      for (const child of base.namedChildren) {
        if (!['name', 'qualified_name', 'relative_name'].includes(child.type)) continue
        const expanded = expandClassName(namespace, classUses, child.text)
        if (expanded !== '') type.extends.push(expanded)
      }
    }
    const interfaces = childOfType(node, 'class_interface_clause')
    if (interfaces !== undefined) {
      for (const child of interfaces.namedChildren) {
        if (!['name', 'qualified_name', 'relative_name'].includes(child.type)) continue
        const expanded = expandClassName(namespace, classUses, child.text)
        if (expanded !== '') type.implements.push(expanded)
      }
    }
    if (kind === 'enum') {
      const backing = node.namedChildren.find((child) => child.type === 'primitive_type')
      if (backing !== undefined) type.enumBackingType = backing.text
    }
    const body = field(node, 'body')
    if (body !== undefined) collectMembers(body, type, namespace, classUses, lines)
    classes.push(type)
  }
  return classes
}

/** 顶层函数声明。 */
function collectFunctions(root, fileNamespace, classUses, lines) {
  const functions = []
  for (const node of root.descendantsOfType('function_definition')) {
    const nameNode = field(node, 'name')
    if (nameNode === undefined) continue
    const namespace = namespaceAt(node, fileNamespace)
    const name = nameNode.text
    const info = docInfoOf(node, lines)
    const parameters = field(node, 'parameters')
    const params = []
    for (const parameter of parameters?.namedChildren ?? []) {
      if (!['simple_parameter', 'variadic_parameter'].includes(parameter.type)) continue
      const record = parameterOf(parameter, info.docTypes.params)
      if (record !== undefined) params.push(record)
    }
    functions.push({
      kind: 'function',
      name,
      fqn: namespace === '' ? name : `${namespace}\\${name}`,
      nameRange: rangeOf(nameNode),
      range: rangeOf(node),
      doc: info.doc,
      docTypes: info.docTypes,
      params,
      returnType: typeTextOf(field(node, 'return_type')),
    })
  }
  return functions
}

/** 顶层常量声明（`const A = 1;`）与 `define('X', ...)`。 */
function collectGlobalConsts(root, fileNamespace, lines) {
  const consts = []
  for (const node of root.descendantsOfType('const_declaration')) {
    if (hasAncestorOfType(node, new Set(['declaration_list', 'enum_declaration_list'])) !== undefined) continue
    const namespace = namespaceAt(node, fileNamespace)
    const info = docInfoOf(node, lines)
    for (const element of node.namedChildren) {
      if (element.type !== 'const_element') continue
      const nameNode = element.namedChildren.find((child) => child.type === 'name')
      if (nameNode === undefined) continue
      const valueNode = [...element.namedChildren].reverse().find((child) => child !== nameNode)
      const name = nameNode.text
      consts.push({
        kind: 'const',
        name,
        fqn: namespace === '' ? name : `${namespace}\\${name}`,
        nameRange: rangeOf(nameNode),
        range: rangeOf(node),
        doc: info.doc,
        valueText: typeTextOf(valueNode).slice(0, 120),
      })
    }
  }
  for (const call of root.descendantsOfType('function_call_expression')) {
    const callee = field(call, 'function')
    if (callee === undefined || callee.text.toLowerCase() !== 'define') continue
    const argumentsNode = field(call, 'arguments')
    const first = argumentsNode?.namedChildren.find((child) => child.type === 'argument')
    const stringNode = first === undefined ? undefined : childOfType(first, 'string')
    if (stringNode === undefined) continue
    const contentNode = childOfType(stringNode, 'string_content') ?? stringNode
    const name = (contentNode.text ?? '').trim()
    if (name === '') continue
    consts.push({
      kind: 'define',
      name,
      fqn: name,
      nameRange: rangeOf(contentNode),
      range: rangeOf(call),
      doc: '',
      valueText: '',
    })
  }
  return consts
}

/** 文件里出现过的标识符（小写、去重、排序）：引用查询的候选文件过滤。 */
function collectNames(root) {
  const names = new Set()
  for (const node of root.descendantsOfType(['name', 'variable_name'])) {
    const text = node.type === 'variable_name' ? variableNameOf(node) : node.text
    const normalized = text.trim().toLowerCase()
    if (normalized !== '') names.add(normalized)
  }
  return [...names].sort()
}

/**
 * 文件里可能指向「外部类型」的原始名字。
 *
 * 只用于 Composer 外部闭包：`new X`、`X::m()`、`$x instanceof X`、属性/参数类型、
 * extends/implements/traits。不持久化到索引里的是从声明记录推导出的那部分。
 */
function collectTypeRefs(root, classes, functions) {
  const refs = new Set()
  const add = (text) => {
    // 保留前导反斜杠：它决定「绝对类名」还是「命名空间相对」，解析时不能丢。
    const normalized = String(text ?? '').trim()
    if (normalized === '' || normalized.includes('$') || normalized.length > 200) return
    refs.add(normalized)
  }
  for (const node of root.descendantsOfType('object_creation_expression')) {
    const target = node.namedChildren.find((child) => ['name', 'qualified_name', 'relative_name'].includes(child.type))
    if (target !== undefined) add(target.text)
  }
  for (const type of ['scoped_call_expression', 'scoped_property_access_expression']) {
    for (const node of root.descendantsOfType(type)) {
      const scope = field(node, 'scope')
      if (scope === undefined) continue
      if (['name', 'qualified_name', 'relative_name'].includes(scope.type)) add(scope.text)
    }
  }
  for (const node of root.descendantsOfType('class_constant_access_expression')) {
    const target = node.namedChildren[0]
    if (target !== undefined && ['name', 'qualified_name', 'relative_name'].includes(target.type)) add(target.text)
  }
  for (const node of root.descendantsOfType('attribute')) {
    const nameNode = node.namedChildren.find((child) => ['name', 'qualified_name', 'relative_name'].includes(child.type))
    if (nameNode !== undefined) add(nameNode.text)
  }
  for (const node of root.descendantsOfType('type_list')) {
    for (const named of node.descendantsOfType('named_type')) add(named.text)
  }
  for (const node of root.descendantsOfType('binary_expression')) {
    if (field(node, 'operator')?.text !== 'instanceof') continue
    const right = field(node, 'right')
    if (right !== undefined) add(right.text)
  }
  for (const type of classes) {
    for (const member of type.members ?? []) {
      if (member.type !== '') add(member.type)
      for (const parameter of member.params ?? []) if (parameter.type !== '') add(parameter.type)
    }
  }
  for (const fn of functions) {
    if (fn.returnType !== '') add(fn.returnType)
    for (const parameter of fn.params ?? []) if (parameter.type !== '') add(parameter.type)
  }
  return [...refs].slice(0, 400)
}

/** 语法树 → 文件记录（不含 mtime/size）。 */
export function extractRecordFromTree(root, filePath, lines) {
  const fileNamespace = normalizeFqn(root.descendantsOfType('namespace_definition')[0]?.childForFieldName('name')?.text ?? '')
  const uses = collectUses(root)
  const classUses = new Map()
  for (const entry of uses.classes) classUses.set(String(entry.alias).toLowerCase(), entry.fqn)
  const classes = collectClasses(root, fileNamespace, classUses, lines)
  const functions = collectFunctions(root, fileNamespace, classUses, lines)
  const consts = collectGlobalConsts(root, fileNamespace, lines)
  return {
    path: filePath,
    namespace: fileNamespace,
    uses,
    classes,
    functions,
    consts,
    names: collectNames(root),
    typeRefs: collectTypeRefs(root, classes, functions),
    hasError: root.hasError === true,
  }
}

/**
 * 解析源码并抽取出文件记录。
 *
 * @param {string} text
 * @param {string} filePath - 工作区相对 POSIX 路径（外部源码用绝对 POSIX 路径）。
 * @param {{ tree?: object }} [options] - 可复用已解析的语法树。
 */
export async function extractFile(text, filePath, options = {}) {
  const tree = options.tree ?? await parseSource(text)
  try {
    return extractRecordFromTree(tree.rootNode, filePath, text.split('\n'))
  } finally {
    if (options.tree === undefined) tree.delete()
  }
}

/** 同步版本；解析器已预热时可用。 */
export function extractFileSync(text, filePath, options = {}) {
  const tree = options.tree ?? parseSourceSync(text)
  try {
    return extractRecordFromTree(tree.rootNode, filePath, text.split('\n'))
  } finally {
    if (options.tree === undefined) tree.delete()
  }
}

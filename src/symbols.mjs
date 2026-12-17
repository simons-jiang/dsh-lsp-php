/**
 * 文件大纲：把一棵 PHP 语法树投影成目录符号。
 *
 * 与 `dsh-lsp-java/src/symbols.mjs` 同一套约定：
 * 1. `textDocument/documentSymbol` 的标准实现；
 * 2. 以**纯函数**导出（`symbolsOfSource` / `flatSymbolsOfSource`），宿主回答
 *    「这条引用属于哪个方法」时不用另起一个语言服务器进程。
 *
 * 位置是 tree-sitter 的 `startPosition`/`endPosition`（UTF-16 列，与 LSP 一致）。
 */

import { ensureParser, parseSourceSync, pointOf, CLASS_NODE_TYPES } from './index/parse.mjs'

/** LSP `SymbolKind`。PHP 的 trait 按 class 显示，const 用 Constant。 */
const KIND_ID = {
  class: 5,
  interface: 11,
  trait: 5,
  enum: 10,
  method: 6,
  function: 12,
  field: 8,
  constant: 14,
  enumConstant: 22,
}

/** tree-sitter 节点类型 → 记号种类。 */
const TYPE_KIND = {
  class_declaration: 'class',
  interface_declaration: 'interface',
  trait_declaration: 'trait',
  enum_declaration: 'enum',
}

function fieldOf(node, name) {
  const child = node.childForFieldName(name)
  return child === null ? undefined : child
}

function rangeOfNode(node) {
  return { start: pointOf(node.startPosition), end: pointOf(node.endPosition) }
}

function nameNodeOf(node) {
  return fieldOf(node, 'name')
}

function nameOf(node) {
  return nameNodeOf(node)?.text ?? ''
}

/** `$foo` → `foo`；属性/参数的名字节点是 `variable_name`。 */
function variableNameOf(node) {
  const text = node?.text ?? ''
  return text.startsWith('$') ? text.slice(1) : text
}

/** 形参类型：`?Foo $x`、`Foo|Bar $x`、`Foo ...$rest`。 */
function parameterTypesOf(node) {
  const parameters = fieldOf(node, 'parameters')
  if (parameters === undefined) return []
  const types = []
  for (const parameter of parameters.namedChildren) {
    if (!['simple_parameter', 'property_promotion_parameter', 'variadic_parameter'].includes(parameter.type)) continue
    const type = fieldOf(parameter, 'type')?.text.trim() ?? ''
    if (type === '') continue
    types.push(parameter.type === 'variadic_parameter' ? `${type}...` : type)
  }
  return types
}

function signatureOf(node, name) {
  return `${name}(${parameterTypesOf(node).join(', ')})`
}

function makeSymbol(node, kind, name, detail, selectionNode) {
  return {
    name,
    kind,
    detail,
    range: rangeOfNode(node),
    selectionRange: selectionNode === undefined ? rangeOfNode(node) : rangeOfNode(selectionNode),
    children: [],
  }
}

/** 类体里的一行成员。 */
function memberSymbols(body) {
  const symbols = []
  for (const child of body.namedChildren) {
    if (child.type === 'method_declaration') {
      symbols.push(makeSymbol(child, 'method', nameOf(child), signatureOf(child, nameOf(child)), nameNodeOf(child)))
      continue
    }
    if (child.type === 'property_declaration') {
      symbols.push(...propertySymbols(child))
      continue
    }
    if (child.type === 'const_declaration') {
      symbols.push(...constSymbols(child))
      continue
    }
    if (child.type === 'enum_case') {
      symbols.push(makeSymbol(child, 'enumConstant', nameOf(child), '', nameNodeOf(child)))
    }
  }
  return symbols
}

/**
 * 属性声明 → 每个 `$x` 一个符号。
 *
 * 范围从声明开头（修饰符、类型）到该元素结尾，属性初始化器里的调用就落在
 * 它自己的范围里，归属是属性本身。
 */
function propertySymbols(declaration) {
  const type = fieldOf(declaration, 'type')?.text.trim() ?? ''
  const symbols = []
  for (const element of declaration.namedChildren) {
    if (element.type !== 'property_element') continue
    const nameNode = fieldOf(element, 'name') ?? element.namedChildren.find((child) => child.type === 'variable_name')
    const name = variableNameOf(nameNode)
    if (name === '' || nameNode === undefined) continue
    const symbol = makeSymbol(declaration, 'field', name, type, nameNode)
    symbol.range = { start: pointOf(declaration.startPosition), end: pointOf(element.endPosition) }
    symbols.push(symbol)
  }
  return symbols
}

function constSymbols(declaration) {
  const type = fieldOf(declaration, 'type')?.text.trim() ?? ''
  const symbols = []
  for (const element of declaration.namedChildren) {
    if (element.type !== 'const_element') continue
    const nameNode = element.namedChildren.find((child) => child.type === 'name')
    if (nameNode === undefined) continue
    symbols.push(makeSymbol(declaration, 'constant', nameNode.text, type, nameNode))
  }
  return symbols
}

function typeSymbol(node) {
  const name = nameOf(node)
  const symbol = makeSymbol(node, TYPE_KIND[node.type], name, '', nameNodeOf(node))
  const body = fieldOf(node, 'body')
  if (body !== undefined) symbol.children = memberSymbols(body)
  return symbol
}

/**
 * 一棵语法树 → 顶层类型 + 顶层函数。
 *
 * PHP 的类不能嵌套，方法节点是 `method_declaration`，所以其余
 * `function_definition` 就是命名空间/文件里的普通函数（闭包是
 * `anonymous_function`，不会混进来）。
 */
export function symbolsOfTree(root) {
  const symbols = []
  for (const node of root.descendantsOfType([...CLASS_NODE_TYPES])) {
    if (nameNodeOf(node) === undefined) continue
    symbols.push(typeSymbol(node))
  }
  for (const node of root.descendantsOfType('function_definition')) {
    if (nameNodeOf(node) === undefined) continue
    symbols.push(makeSymbol(node, 'function', nameOf(node), signatureOf(node, nameOf(node)), nameNodeOf(node)))
  }
  return symbols.sort((left, right) => left.range.start.line - right.range.start.line
    || left.range.start.character - right.range.start.character)
}

/** 源码 → 目录符号（同步；调用前必须 `await prepareSymbols()`）。 */
export function symbolsOfSource(text) {
  const tree = parseSourceSync(text)
  try {
    return symbolsOfTree(tree.rootNode)
  } finally {
    tree.delete()
  }
}

/**
 * 源码 → 扁平大纲，每个符号带父级限定名（行与列都是 0 基）。
 *
 * `startLine` 用于判断归属（范围含属性/修饰符），`selectionLine` 是名字所在
 * 行，跳转用它。
 */
export function flatSymbolsOfSource(text) {
  const flat = []
  const walk = (symbols, parent) => {
    for (const symbol of symbols) {
      const qualified = parent === '' ? symbol.name : `${parent}.${symbol.name}`
      flat.push({
        name: symbol.name,
        kind: symbol.kind,
        detail: symbol.detail,
        parent,
        startLine: symbol.range.start.line,
        endLine: symbol.range.end.line,
        startCharacter: symbol.range.start.character,
        endCharacter: symbol.range.end.character,
        selectionLine: symbol.selectionRange.start.line,
        selectionCharacter: symbol.selectionRange.start.character,
      })
      walk(symbol.children, qualified)
    }
  }
  walk(symbolsOfSource(text), '')
  return flat
}

/** 预热解析器（wasm 加载一次）。 */
export async function prepareSymbols() {
  await ensureParser()
}

/** 源码 → 目录符号（异步入口，自己预热解析器）。 */
export async function documentSymbols(text) {
  await ensureParser()
  return symbolsOfSource(text)
}

/** 源码 → 扁平大纲（异步入口，自己预热解析器）。 */
export async function flatSymbols(text) {
  await ensureParser()
  return flatSymbolsOfSource(text)
}

export { KIND_ID, TYPE_KIND }

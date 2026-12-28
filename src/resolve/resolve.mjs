/**
 * 定义 / 引用 / 实现解析。
 *
 * 精度优先：接收者类型解析不出来时不做全局同名猜测（除非工作区里恰好只有一个同名
 * 方法声明），让 UI 的「未找到定义」如实出现，而不是把用户带到无关文件。
 */

import { pathToFileURL } from 'node:url'
import { fromPosix } from '../paths.mjs'
import { isBuiltinFunction, resolveConstant, resolveFunction, resolveStaticScopeType } from './names.mjs'
import { contextOfType, isSubtype, resolveTypeCandidates, subtypeClosure, typeDeclOf } from './types.mjs'
import {
  findConstantOrCase,
  findMethod,
  findProperty,
  overridingMethods,
  resolveMethod,
  traitUsers,
} from './members.mjs'
import { inferExpressionType, localDeclarationAt, receiverTypes } from './scope.mjs'
import { symbolAt } from './symbol.mjs'

/** 类型/成员/函数/全局常量/局部变量目标。 */
function fieldOf(node, name) {
  const child = node?.childForFieldName(name)
  return child === null || child === undefined ? undefined : child
}

/** 节点起始位置。 */
function positionOfNameNode(node) {
  return { line: node.startPosition.row, character: node.startPosition.column }
}

/** 路径 → file URI（工作区相对路径与外部绝对路径都支持）。 */
function uriOf(index, path) {
  if (typeof path !== 'string' || path === '') return ''
  const absolute = path.startsWith('/') || /^[A-Za-z]:\//.test(path) ? path : fromPosix(index.rootPath, path)
  return pathToFileURL(absolute).href
}

/** 目标 → 范围。 */
function rangeOfTarget(target) {
  if (target.kind === 'type') return target.type.nameRange
  if (target.kind === 'member') return target.member.nameRange
  if (target.kind === 'function') return target.fn.nameRange
  if (target.kind === 'constGlobal') return target.entry.member.nameRange
  return {
    start: { line: target.node.startPosition.row, character: target.node.startPosition.column },
    end: { line: target.node.endPosition.row, character: target.node.endPosition.column },
  }
}

/** 目标 → LSP Location。 */
function locationOf(index, context, target) {
  const path = target.kind === 'local'
    ? (target.context?.relPath ?? context.relPath)
    : target.kind === 'type'
      ? target.type.path
      : target.kind === 'member'
        ? target.type.path
        : target.kind === 'function'
          ? target.fn.path
          : target.entry.path
  const uri = uriOf(index, path)
  return uri === '' ? undefined : { uri, range: rangeOfTarget(target) }
}

/** 位置去重。 */
function dedupeLocations(locations) {
  const seen = new Set()
  const result = []
  for (const location of locations) {
    const key = `${location.uri}|${location.range.start.line}|${location.range.start.character}|${location.range.end.line}|${location.range.end.character}`
    if (seen.has(key)) continue
    seen.add(key)
    result.push(location)
  }
  return result
}

/** 目标是否指向同一个声明（方法按 override 契约合并）。 */
function sameTarget(index, left, right) {
  if (left === undefined || right === undefined || left.kind !== right.kind) return false
  if (left.kind === 'type') return left.type.fqn.toLowerCase() === right.type.fqn.toLowerCase()
  if (left.kind === 'member') {
    if (left.type.fqn.toLowerCase() === right.type.fqn.toLowerCase()
      && left.member.nameRange.start.line === right.member.nameRange.start.line
      && left.member.nameRange.start.character === right.member.nameRange.start.character) {
      return true
    }
    if (left.member.kind === 'method' && right.member.kind === 'method'
      && left.member.name.toLowerCase() === right.member.name.toLowerCase()) {
      return isSubtype(index, left.type.fqn, right.type.fqn) || isSubtype(index, right.type.fqn, left.type.fqn)
    }
    return false
  }
  if (left.kind === 'function') return left.fn.fqn.toLowerCase() === right.fn.fqn.toLowerCase()
  if (left.kind === 'constGlobal') return left.entry.member.fqn.toLowerCase() === right.entry.member.fqn.toLowerCase()
  if (left.kind === 'local') {
    return left.context?.relPath === right.context?.relPath
      && left.node.startPosition.row === right.node.startPosition.row
      && left.node.startPosition.column === right.node.startPosition.column
  }
  return false
}

/** 当前文件里按名字与起始位置找成员声明。 */
function memberTargetAt(context, typeFqn, name, node, kind) {
  const type = context.typeByFqn(typeFqn)
  if (type === undefined) return undefined
  const member = (type.members ?? []).find((entry) => (
    (kind === undefined || entry.kind === kind)
    && entry.nameRange.start.line === node.startPosition.row
    && entry.nameRange.start.character === node.startPosition.column
  ))
  return member === undefined ? undefined : { kind: 'member', type, member }
}

/** 当前文件里按名字与起始位置找函数声明。 */
function functionTargetAt(context, name, node) {
  const fn = (context.functions ?? []).find((entry) => (
    entry.name === name
    && entry.nameRange.start.line === node.startPosition.row
    && entry.nameRange.start.character === node.startPosition.column
  ))
  return fn === undefined ? undefined : { kind: 'function', fn }
}

/** 工作区里只有一个同名方法时，允许用它兜底（接收者类型未知的静态工具类调用）。 */
function uniqueMethod(index, name) {
  const entries = index.maps.methodsByLowerName.get(String(name).toLowerCase()) ?? []
  return entries.length === 1 ? entries[0] : undefined
}

/**
 * 光标处符号 → 声明目标。
 *
 * target: `{kind:'type'|'member'|'function'|'constGlobal'|'local'|'builtin'}`
 */
export function resolveTargets(index, context, symbol, position) {
  if (symbol === undefined) return []
  switch (symbol.kind) {
    case 'classDeclaration': {
      const fqn = context.enclosingClassFqn(symbol.node)
      const type = context.typeByFqn(fqn) ?? typeDeclOf(index, fqn)
      return type === undefined ? [] : [{ kind: 'type', type }]
    }
    case 'methodDeclaration': {
      const ownerFqn = context.enclosingClassFqn(symbol.node)
      const found = memberTargetAt(context, ownerFqn, symbol.name, symbol.node, 'method')
      return found === undefined ? [] : [found]
    }
    case 'functionDeclaration': {
      const found = functionTargetAt(context, symbol.name, symbol.node)
      return found === undefined ? [] : [found]
    }
    case 'propertyDeclaration': {
      const ownerFqn = context.enclosingClassFqn(symbol.node)
      const found = memberTargetAt(context, ownerFqn, symbol.name, symbol.node, 'property')
      return found === undefined ? [] : [found]
    }
    case 'constantDeclaration': {
      const ownerFqn = context.enclosingClassFqn(symbol.node)
      if (ownerFqn !== '') {
        const found = memberTargetAt(context, ownerFqn, symbol.name, symbol.node, 'const')
        if (found !== undefined) return [found]
      }
      const entry = (context.consts ?? []).find((constant) => (
        constant.name === symbol.name
        && constant.nameRange.start.line === symbol.node.startPosition.row
        && constant.nameRange.start.character === symbol.node.startPosition.column
      ))
      return entry === undefined ? [] : [{ kind: 'constGlobal', entry: { member: entry, path: context.relPath } }]
    }
    case 'enumCaseDeclaration': {
      const ownerFqn = context.enclosingClassFqn(symbol.node)
      const found = memberTargetAt(context, ownerFqn, symbol.name, symbol.node, 'enumCase')
      return found === undefined ? [] : [found]
    }
    case 'parameterDeclaration': {
      return [{ kind: 'local', context, node: symbol.node, name: symbol.name }]
    }
    case 'import': {
      const fqn = symbol.importFqn
      if (symbol.importType === 'function') {
        const entry = resolveFunction(index, context, `\\${fqn}`)
        return entry === undefined ? [] : [{ kind: 'function', fn: entry.member }]
      }
      if (symbol.importType === 'const') {
        const entry = resolveConstant(index, context, `\\${fqn}`)
        return entry === undefined ? [] : [{ kind: 'constGlobal', entry }]
      }
      return resolveTypeCandidates(index, context, `\\${fqn}`).map((type) => ({ kind: 'type', type }))
    }
    case 'methodCall': {
      const results = []
      if (symbol.scope !== undefined) {
        const scope = resolveStaticScopeType(index, context, symbol.scope)
        if (scope !== undefined) {
          const found = resolveMethod(index, scope.type, symbol.name, { staticCall: true })
          if (found !== undefined) results.push({ kind: 'member', ...found })
        }
      } else {
        for (const receiver of receiverTypes(index, context, symbol.receiver, position)) {
          const found = resolveMethod(index, receiver, symbol.name)
          if (found !== undefined) results.push({ kind: 'member', ...found })
          if (results.length > 0) break
        }
      }
      if (results.length === 0) {
        const unique = uniqueMethod(index, symbol.name)
        if (unique !== undefined) results.push({ kind: 'member', ...unique })
      }
      return results
    }
    case 'propertyAccess': {
      const results = []
      if (symbol.scope !== undefined) {
        const scope = resolveStaticScopeType(index, context, symbol.scope)
        if (scope !== undefined) {
          const found = findProperty(index, scope.type, symbol.name)
          if (found !== undefined) results.push({ kind: 'member', ...found })
        }
      } else {
        for (const receiver of receiverTypes(index, context, symbol.receiver, position)) {
          const found = findProperty(index, receiver, symbol.name)
          if (found !== undefined) results.push({ kind: 'member', ...found })
          if (results.length > 0) break
        }
      }
      return results
    }
    case 'constantAccess': {
      const scope = resolveStaticScopeType(index, context, symbol.scope)
      if (scope === undefined) return []
      const found = findConstantOrCase(index, scope.type, symbol.name)
      return found === undefined ? [] : [{ kind: 'member', ...found }]
    }
    case 'functionCall': {
      const entry = resolveFunction(index, context, symbol.name)
      if (entry !== undefined) return [{ kind: 'function', fn: entry.member }]
      if (isBuiltinFunction(symbol.name)) return [{ kind: 'builtin', name: symbol.name }]
      return []
    }
    case 'constructorCall': {
      const results = []
      for (const type of resolveTypeCandidates(index, context, symbol.name)) {
        // 构造器可能继承自父类。
        const found = findMethod(index, type, '__construct')
        results.push(found === undefined ? { kind: 'type', type } : { kind: 'member', type: found.type, member: found.member })
      }
      return results
    }
    case 'typeReference': {
      return resolveTypeCandidates(index, context, symbol.name).map((type) => ({ kind: 'type', type }))
    }
    case 'constantReference': {
      const entry = resolveConstant(index, context, symbol.name)
      return entry === undefined ? [] : [{ kind: 'constGlobal', entry }]
    }
    case 'variable': {
      if (symbol.name === 'this') {
        const selfFqn = context.enclosingClassFqn(symbol.node)
        const type = typeDeclOf(index, selfFqn)
        return type === undefined ? [] : [{ kind: 'type', type }]
      }
      const declaration = localDeclarationAt(context, symbol.node, symbol.name, position)
      if (declaration === undefined) return []
      return [{
        kind: 'local',
        context,
        node: declaration.nameNode ?? declaration.node,
        name: symbol.name,
        declaration,
      }]
    }
    default:
      return []
  }
}

/** 解析定义（目标 → 位置）。 */
export function resolveDefinition(index, context, symbol, position) {
  const targets = resolveTargets(index, context, symbol, position)
  const locations = targets
    .filter((target) => target.kind !== 'builtin')
    .map((target) => locationOf(index, context, target))
    .filter((location) => location !== undefined)
  return dedupeLocations(locations)
}

/** 名称 → 候选文件集合（用索引里的标识符集合过滤）。 */
function candidateFiles(index, names) {
  const files = new Set()
  for (const name of names) {
    for (const relativePath of index.maps.filesByName.get(String(name).toLowerCase()) ?? []) files.add(relativePath)
  }
  return files
}

/** 某个 FQN 被哪些文件 `use` 过（别名引用也要算进候选文件）。 */
function importersOf(index, fqn) {
  return new Set(index.maps.filesByUseFqn.get(String(fqn).toLowerCase()) ?? [])
}

/** 文件里给某个 FQN 用的别名（没有别名时返回最后一段）。 */
function aliasOf(index, relativePath, fqn) {
  const record = index.maps.fileByPath.get(relativePath)
  const lower = String(fqn).toLowerCase()
  for (const kind of ['classes', 'functions', 'consts']) {
    for (const entry of record?.uses?.[kind] ?? []) {
      if (String(entry.fqn).toLowerCase() === lower) return entry.alias
    }
  }
  return String(fqn).split('\\').pop()
}

/** 名字节点是否可能引用某个类型（按简单名或该文件的别名做廉价预过滤）。 */
function typeNameMayMatch(node, name, alias) {
  if (node.type === 'qualified_name') {
    const segments = node.text.replace(/^\s*\\+/, '').split('\\')
    const last = segments[segments.length - 1] ?? ''
    if (last.toLowerCase() === name.toLowerCase()) return true
    return alias !== '' && (segments[0] ?? '').toLowerCase() === alias.toLowerCase()
  }
  const text = node.text.replace(/^\s*\\+/, '').toLowerCase()
  return text === name.toLowerCase() || (alias !== '' && text === alias.toLowerCase())
}

/** 候选文件 → 上下文（当前文件直接用已解析的上下文）。 */
async function contextOfFile(index, store, context, relativePath) {
  // 引用查询会连续解析很多候选文件，AST 缓存可能把当前文件淘汰掉；
  // 树被释放后不能再读，否则 `rootNode` 是 null。
  if (relativePath === context.relPath && context.tree?.rootNode != null) return context
  return store.get(relativePath)
}

/** 类型引用（类名、new、extends、use 导入、attribute、instanceof...）。 */
async function collectTypeReferences(index, context, target, store, add, deadline) {
  const type = target.type
  const files = new Set([...candidateFiles(index, [type.name]), ...importersOf(index, type.fqn)])
  files.add(context.relPath)
  for (const relativePath of [...files].sort()) {
    if (Date.now() > deadline) return
    const fileContext = await contextOfFile(index, store, context, relativePath)
    if (fileContext === undefined || fileContext.tree?.rootNode == null) continue
    const alias = aliasOf(index, relativePath, type.fqn)
    for (const nodeType of ['name', 'qualified_name']) {
      for (const node of fileContext.tree.rootNode.descendantsOfType(nodeType)) {
        if (nodeType === 'name' && node.parent?.type === 'qualified_name') continue
        if (!typeNameMayMatch(node, type.name, alias)) continue
        const position = positionOfNameNode(node)
        const symbol = symbolAt(fileContext, position)
        if (symbol === undefined) continue
        if (!['typeReference', 'constructorCall', 'import'].includes(symbol.kind)) continue
        const targets = resolveTargets(index, fileContext, symbol, position)
        if (!targets.some((candidate) => sameTarget(index, candidate, target))) continue
        if (!add(locationOf(index, fileContext, { kind: 'local', context: fileContext, node }))) return
      }
    }
  }
}

/** 方法调用 / 静态调用。 */
async function collectMethodReferences(index, context, target, store, add, deadline) {
  const name = target.member.name
  const files = candidateFiles(index, [name])
  for (const relativePath of files) {
    if (Date.now() > deadline) return
    const fileContext = await contextOfFile(index, store, context, relativePath)
    if (fileContext === undefined || fileContext.tree?.rootNode == null) continue
    for (const nodeType of ['member_call_expression', 'nullsafe_member_call_expression', 'scoped_call_expression']) {
      for (const node of fileContext.tree.rootNode.descendantsOfType(nodeType)) {
        const nameNode = fieldOf(node, 'name')
        if (nameNode === undefined || nameNode.text.toLowerCase() !== name.toLowerCase()) continue
        const position = positionOfNameNode(nameNode)
        const symbol = symbolAt(fileContext, position)
        if (symbol === undefined || symbol.kind !== 'methodCall') continue
        const targets = resolveTargets(index, fileContext, symbol, position)
        if (!targets.some((candidate) => sameTarget(index, candidate, target))) continue
        if (!add(locationOf(index, fileContext, { kind: 'local', context: fileContext, node: nameNode }))) return
      }
    }
  }
}

/** 属性访问。 */
async function collectPropertyReferences(index, context, target, store, add, deadline) {
  const name = target.member.name
  const files = candidateFiles(index, [name])
  for (const relativePath of files) {
    if (Date.now() > deadline) return
    const fileContext = await contextOfFile(index, store, context, relativePath)
    if (fileContext === undefined || fileContext.tree?.rootNode == null) continue
    for (const nodeType of ['member_access_expression', 'nullsafe_member_access_expression', 'scoped_property_access_expression']) {
      for (const node of fileContext.tree.rootNode.descendantsOfType(nodeType)) {
        const nameNode = fieldOf(node, 'name')
        if (nameNode === undefined) continue
        const plain = nameNode.text.replace(/^\$+/, '')
        if (plain !== name) continue
        const position = positionOfNameNode(nameNode)
        const symbol = symbolAt(fileContext, position)
        if (symbol === undefined || symbol.kind !== 'propertyAccess') continue
        const targets = resolveTargets(index, fileContext, symbol, position)
        if (!targets.some((candidate) => sameTarget(index, candidate, target))) continue
        if (!add(locationOf(index, fileContext, { kind: 'local', context: fileContext, node: nameNode }))) return
      }
    }
  }
}

/** 类常量 / 枚举 case。 */
async function collectConstantReferences(index, context, target, store, add, deadline) {
  const name = target.member.name
  const files = candidateFiles(index, [name])
  for (const relativePath of files) {
    if (Date.now() > deadline) return
    const fileContext = await contextOfFile(index, store, context, relativePath)
    if (fileContext === undefined || fileContext.tree?.rootNode == null) continue
    for (const node of fileContext.tree.rootNode.descendantsOfType('class_constant_access_expression')) {
      const targetNode = node.namedChildren[1]
      if (targetNode === undefined || targetNode.text !== name) continue
      const position = positionOfNameNode(targetNode)
      const symbol = symbolAt(fileContext, position)
      if (symbol === undefined) continue
      if (symbol.kind !== 'constantAccess' && symbol.kind !== 'typeReference') continue
      const targets = resolveTargets(index, fileContext, symbol, position)
      if (!targets.some((candidate) => sameTarget(index, candidate, target))) continue
      if (!add(locationOf(index, fileContext, { kind: 'local', context: fileContext, node: targetNode }))) return
    }
  }
}

/** 函数调用。 */
async function collectFunctionReferences(index, context, target, store, add, deadline) {
  const name = target.fn.name
  const files = new Set([...candidateFiles(index, [name]), ...importersOf(index, target.fn.fqn)])
  files.add(context.relPath)
  for (const relativePath of [...files].sort()) {
    if (Date.now() > deadline) return
    const fileContext = await contextOfFile(index, store, context, relativePath)
    if (fileContext === undefined || fileContext.tree?.rootNode == null) continue
    const alias = aliasOf(index, relativePath, target.fn.fqn)
    for (const node of fileContext.tree.rootNode.descendantsOfType('function_call_expression')) {
      const callee = fieldOf(node, 'function')
      if (callee === undefined || !['name', 'qualified_name'].includes(callee.type)) continue
      if (!typeNameMayMatch(callee, name, alias)) continue
      const position = positionOfNameNode(callee)
      const symbol = symbolAt(fileContext, position)
      if (symbol === undefined || symbol.kind !== 'functionCall') continue
      const targets = resolveTargets(index, fileContext, symbol, position)
      if (!targets.some((candidate) => sameTarget(index, candidate, target))) continue
      if (!add(locationOf(index, fileContext, { kind: 'local', context: fileContext, node: callee }))) return
    }
  }
}

/** 全局常量（裸名字）。 */
async function collectGlobalConstantReferences(index, context, target, store, add, deadline) {
  const name = target.entry.member.name
  const files = new Set([...candidateFiles(index, [name]), ...importersOf(index, target.entry.member.fqn)])
  files.add(context.relPath)
  for (const relativePath of [...files].sort()) {
    if (Date.now() > deadline) return
    const fileContext = await contextOfFile(index, store, context, relativePath)
    if (fileContext === undefined || fileContext.tree?.rootNode == null) continue
    const alias = aliasOf(index, relativePath, target.entry.member.fqn)
    for (const node of fileContext.tree.rootNode.descendantsOfType('name')) {
      if (node.parent?.type === 'qualified_name') continue
      if (!typeNameMayMatch(node, name, alias)) continue
      const position = positionOfNameNode(node)
      const symbol = symbolAt(fileContext, position)
      if (symbol === undefined || symbol.kind !== 'constantReference') continue
      const targets = resolveTargets(index, fileContext, symbol, position)
      if (!targets.some((candidate) => sameTarget(index, candidate, target))) continue
      if (!add(locationOf(index, fileContext, { kind: 'local', context: fileContext, node }))) return
    }
  }
}

/** 局部变量 / 参数：只查当前文件。 */
async function collectLocalReferences(index, context, target, add, deadline) {
  const fileContext = target.context ?? context
  const name = target.name ?? ''
  for (const node of fileContext.tree.rootNode.descendantsOfType('variable_name')) {
    if (node.text.replace(/^\$+/, '') !== name) continue
    const position = positionOfNameNode(node)
    const declaration = localDeclarationAt(fileContext, node, name, position)
    if (declaration === undefined) continue
    const declarationRange = declaration.nameNode?.startPosition ?? declaration.node.startPosition
    if (declarationRange.row !== target.node.startPosition.row || declarationRange.column !== target.node.startPosition.column) {
      if (declaration.nameNode?.equals(target.node) !== true && declaration.node.equals(target.node) !== true) continue
    }
    if (!add(locationOf(index, fileContext, { kind: 'local', context: fileContext, node }))) return
    if (Date.now() > deadline) return
  }
}

/**
 * 引用查询。
 *
 * 恒包含声明；方法按 override/契约关系合并；时间预算默认 5s、结果上限 2000。
 *
 * @returns {Promise<{uri: string, range: object}[]>}
 */
export async function resolveReferences(index, context, symbol, position, store, options = {}) {
  const targets = resolveTargets(index, context, symbol, position)
  if (targets.length === 0) return []
  const maxResults = options.maxResults ?? 2000
  const deadline = Date.now() + (options.timeoutMs ?? 5000)
  const locations = []
  const seen = new Set()
  const add = (location) => {
    if (locations.length >= maxResults) return false
    const key = `${location.uri}|${location.range.start.line}|${location.range.start.character}|${location.range.end.line}|${location.range.end.character}`
    if (seen.has(key)) return true
    seen.add(key)
    locations.push(location)
    return true
  }

  for (const target of targets) {
    if (target.kind === 'builtin') continue
    add(locationOf(index, context, target))
  }
  for (const target of targets) {
    if (locations.length >= maxResults || Date.now() > deadline) break
    if (target.kind === 'type') await collectTypeReferences(index, context, target, store, add, deadline)
    else if (target.kind === 'member' && target.member.kind === 'method') await collectMethodReferences(index, context, target, store, add, deadline)
    else if (target.kind === 'member' && target.member.kind === 'property') await collectPropertyReferences(index, context, target, store, add, deadline)
    else if (target.kind === 'member') await collectConstantReferences(index, context, target, store, add, deadline)
    else if (target.kind === 'function') await collectFunctionReferences(index, context, target, store, add, deadline)
    else if (target.kind === 'constGlobal') await collectGlobalConstantReferences(index, context, target, store, add, deadline)
    else if (target.kind === 'local') await collectLocalReferences(index, context, target, add, deadline)
  }
  return dedupeLocations(locations)
}

/** 类型的所有「实现」：具体子类/枚举；trait 用它的类；接口没有实现时回退子接口。 */
function implementingTypes(index, type) {
  if (type.kind === 'trait') {
    const users = traitUsers(index, type.fqn).filter((entry) => entry.kind === 'class')
    return users
  }
  const concrete = []
  const interfaces = []
  for (const fqn of subtypeClosure(index, type.fqn)) {
    const child = typeDeclOf(index, fqn)
    if (child === undefined) continue
    if (child.kind === 'class' || child.kind === 'record' || child.kind === 'enum') concrete.push(child)
    else if (child.kind === 'interface') interfaces.push(child)
  }
  return concrete.length > 0 ? concrete : interfaces
}

/**
 * 实现查询。
 *
 * 方法：在子类型闭包里找同名方法声明；类型：返回具体子类型。
 */
export function resolveImplementation(index, context, symbol, position) {
  if (symbol === undefined) return []
  const locations = []
  const addMember = (entry) => {
    locations.push({ uri: uriOf(index, entry.type.path), range: entry.member.nameRange })
  }
  const addType = (type) => {
    locations.push({ uri: uriOf(index, type.path), range: type.nameRange })
  }
  if (symbol.kind === 'classDeclaration' || symbol.kind === 'typeReference' || symbol.kind === 'constructorCall') {
    for (const type of resolveTypeCandidates(index, context, symbol.name)) {
      for (const implementation of implementingTypes(index, type)) addType(implementation)
    }
    return dedupeLocations(locations)
  }
  if (symbol.kind === 'methodDeclaration') {
    const ownerFqn = context.enclosingClassFqn(symbol.node)
    const owner = context.typeByFqn(ownerFqn)
    const member = (owner?.members ?? []).find((entry) => (
      entry.kind === 'method'
      && entry.name === symbol.name
      && entry.nameRange.start.line === symbol.node.startPosition.row
      && entry.nameRange.start.character === symbol.node.startPosition.column
    ))
    if (owner === undefined || member === undefined) return []
    for (const entry of overridingMethods(index, owner, member)) addMember(entry)
    return dedupeLocations(locations)
  }
  if (symbol.kind === 'methodCall') {
    for (const target of resolveTargets(index, context, symbol, position)) {
      if (target.kind !== 'member' || target.member.kind !== 'method') continue
      for (const entry of overridingMethods(index, target.type, target.member)) addMember(entry)
    }
    return dedupeLocations(locations)
  }
  return []
}

/** 悬停等场景需要复用的查找。 */
export { contextOfType, inferExpressionType, uriOf }

/**
 * 光标处符号识别：把 LSP 位置变成 `{ kind, name, node, receiver?, scope?, argCount? }`。
 *
 * 只认「名字」所在的位置；落在参数、字面量或括号上时返回 undefined，避免把一次调用
 * 误当成它内部的某个实参。qualified_name 会归一到最外层节点，这样点
 * `App\Models\Order` 的任意一段都按完整类名解析。
 */

import { CLASS_NODE_TYPES } from '../index/parse.mjs'
import { nodeContains } from './context.mjs'

/** 可以当「名字」处理的节点类型。 */
const NAME_TYPES = new Set(['name', 'variable_name', 'relative_scope', 'qualified_name', 'namespace_name', 'relative_name'])

/** 类型表达式容器。 */
const TYPE_CONTAINERS = new Set([
  'named_type',
  'optional_type',
  'union_type',
  'intersection_type',
  'disjunctive_normal_form_type',
  'type_list',
  'bottom_type',
])

/** 类型引用可能出现的父节点。 */
const TYPE_REFERENCE_PARENTS = new Set([
  'base_clause',
  'class_interface_clause',
  'catch_clause',
  'use_declaration',
])

/** 父节点里指定字段的子节点是否就是 node。 */
function isFieldOf(node, parent, fieldName) {
  const child = parent?.childForFieldName(fieldName)
  return child !== null && child !== undefined && child.equals(node)
}

/** 取字段子节点，没有则 undefined。 */
function fieldOf(node, name) {
  const child = node?.childForFieldName(name)
  return child === null ? undefined : child
}

/** 往上找到最外层的 qualified_name / namespace_name。 */
function topmostQualified(node) {
  let current = node
  while (current.parent !== null) {
    const parent = current.parent
    if (parent.type === 'qualified_name' || parent.type === 'namespace_name' || parent.type === 'namespace_name_as_prefix') {
      current = parent
      continue
    }
    break
  }
  return current
}

/** 是否在某种祖先节点下。 */
function ancestorOf(node, types) {
  let current = node.parent
  while (current !== null) {
    if (types.has(current.type)) return current
    current = current.parent
  }
  return undefined
}

/** 实参个数。 */
function argumentCountOf(callNode) {
  const argumentsNode = fieldOf(callNode, 'arguments')
  return argumentsNode === undefined ? 0 : argumentsNode.namedChildren.length
}

/** `variable_name` → 去掉 `$` 的名字；其它节点取原文。 */
function nameOf(node) {
  if (node.type === 'variable_name') return node.text.replace(/^\$+/, '')
  return node.text.replace(/^\s*\\+/, '').trim()
}

/** 名字文本是否为空或纯符号。 */
function usableName(name) {
  return name !== '' && !name.includes('\n')
}

/** 把 `name` 子节点归一成 variable_name / name 本身。 */
function normalizeNode(node) {
  if (node.type === 'name' && node.parent?.type === 'variable_name') return node.parent
  return node
}

/** import 语句的完整 FQN 与类型。 */
function importInfo(node) {
  const declaration = ancestorOf(node, new Set(['namespace_use_declaration']))
  if (declaration === undefined) return undefined
  const clause = ancestorOf(node, new Set(['namespace_use_clause', 'namespace_use_group_clause']))
  if (clause === undefined) return undefined
  const clauseType = fieldOf(clause, 'type')?.text ?? ''
  const declarationType = fieldOf(declaration, 'type')?.text ?? ''
  const type = clauseType === '' ? (declarationType === '' ? 'class' : declarationType) : clauseType
  const target = clause.namedChildren.find((child) => child.type === 'name' || child.type === 'qualified_name' || child.type === 'namespace_name')
  if (target === undefined) return undefined
  if (clause.type === 'namespace_use_group_clause') {
    const prefix = declaration.namedChildren.find((child) => child.type === 'namespace_name')?.text ?? ''
    const fqn = `${prefix.replace(/\\+$/, '')}\\${target.text.replace(/^\\+/, '')}`
    return { fqn: fqn.replace(/^\\+/, ''), type }
  }
  if (target.type === 'qualified_name') return { fqn: target.text.replace(/^\\+/, ''), type }
  return { fqn: target.text.replace(/^\\+/, ''), type }
}

/**
 * 识别光标处符号。
 *
 * @param {import('./context.mjs').FileContext} context
 * @param {{ line: number, character: number }} position
 * @returns {object|undefined}
 */
export function symbolAt(context, position) {
  let node = context.nodeAt(position)
  if (node === null) return undefined

  // 单字符符号上 UI 的 start+1 会落到符号之后的 `(`；当前位置不是名字时回看一格。
  if (!NAME_TYPES.has(node.type)) {
    const previous = context.nodeAt({
      line: position.line,
      character: Math.max(0, position.character - 1),
    })
    if (previous !== null && NAME_TYPES.has(previous.type)) node = previous
  }
  if (!NAME_TYPES.has(node.type)) return undefined

  node = normalizeNode(node)
  if (node.type === 'name' || node.type === 'qualified_name' || node.type === 'namespace_name'
    || node.type === 'relative_name') {
    node = topmostQualified(node)
  }
  const owner = node.parent
  if (owner === null) return undefined
  const rawName = nameOf(node)
  if (!usableName(rawName)) return undefined

  // 声明：类/接口/Trait/枚举名。
  if (CLASS_NODE_TYPES.has(owner.type) && isFieldOf(node, owner, 'name')) {
    return {
      kind: 'classDeclaration',
      name: rawName,
      node,
      isDeclaration: true,
      enclosingClassFqn: context.enclosingClassFqn(node),
    }
  }
  if (owner.type === 'method_declaration' && isFieldOf(node, owner, 'name')) {
    return {
      kind: 'methodDeclaration',
      name: rawName,
      node,
      isDeclaration: true,
      enclosingClassFqn: context.enclosingClassFqn(node),
    }
  }
  if (owner.type === 'function_definition' && isFieldOf(node, owner, 'name')) {
    return {
      kind: 'functionDeclaration',
      name: rawName,
      node,
      isDeclaration: true,
      enclosingClassFqn: '',
    }
  }
  if ((owner.type === 'property_element' || owner.type === 'property_promotion_parameter'
    || owner.type === 'simple_parameter' || owner.type === 'variadic_parameter')
    && node.type === 'variable_name' && isFieldOf(node, owner, 'name')) {
    if (owner.type === 'property_element') {
      return {
        kind: 'propertyDeclaration',
        name: rawName,
        node,
        isDeclaration: true,
        enclosingClassFqn: context.enclosingClassFqn(node),
      }
    }
    return {
      kind: 'parameterDeclaration',
      name: rawName,
      node,
      isDeclaration: true,
      promoted: owner.type === 'property_promotion_parameter',
      enclosingClassFqn: context.enclosingClassFqn(node),
    }
  }
  if (owner.type === 'const_element' && node.type === 'name'
    && owner.namedChildren.find((child) => child.type === 'name')?.equals(node) === true) {
    return {
      kind: 'constantDeclaration',
      name: rawName,
      node,
      isDeclaration: true,
      enclosingClassFqn: context.enclosingClassFqn(node),
    }
  }
  if (owner.type === 'enum_case' && isFieldOf(node, owner, 'name')) {
    return {
      kind: 'enumCaseDeclaration',
      name: rawName,
      node,
      isDeclaration: true,
      enclosingClassFqn: context.enclosingClassFqn(node),
    }
  }

  // import。
  const importAncestor = ancestorOf(node, new Set(['namespace_use_declaration']))
  if (importAncestor !== undefined) {
    const info = importInfo(node)
    if (info === undefined) return undefined
    return {
      kind: 'import',
      name: info.fqn,
      importFqn: info.fqn,
      importType: info.type,
      node,
      isDeclaration: false,
      enclosingClassFqn: '',
    }
  }

  // 命名空间声明里的段不解析。
  if (ancestorOf(node, new Set(['namespace_definition'])) !== undefined) return undefined

  // 静态调用的类名：`Foo::bar()` / `Foo::$prop` 里的 `Foo`。
  if ((owner.type === 'scoped_call_expression' || owner.type === 'scoped_property_access_expression')
    && isFieldOf(node, owner, 'scope')) {
    return {
      kind: 'typeReference',
      name: rawName,
      node,
      isDeclaration: false,
      enclosingClassFqn: context.enclosingClassFqn(node),
    }
  }

  // 方法调用：`$obj->m()` / `Foo::m()` / `$a?->m()`。
  if ((owner.type === 'member_call_expression' || owner.type === 'nullsafe_member_call_expression')
    && isFieldOf(node, owner, 'name')) {
    return {
      kind: 'methodCall',
      name: rawName,
      node,
      receiver: fieldOf(owner, 'object'),
      callNode: owner,
      argCount: argumentCountOf(owner),
      isDeclaration: false,
      enclosingClassFqn: context.enclosingClassFqn(node),
    }
  }
  if (owner.type === 'scoped_call_expression' && isFieldOf(node, owner, 'name')) {
    return {
      kind: 'methodCall',
      name: rawName,
      node,
      scope: fieldOf(owner, 'scope'),
      callNode: owner,
      argCount: argumentCountOf(owner),
      isDeclaration: false,
      enclosingClassFqn: context.enclosingClassFqn(node),
    }
  }

  // 属性访问：`$obj->p` / `Foo::$p`。
  if ((owner.type === 'member_access_expression' || owner.type === 'nullsafe_member_access_expression')
    && isFieldOf(node, owner, 'name')) {
    return {
      kind: 'propertyAccess',
      name: rawName,
      node,
      receiver: fieldOf(owner, 'object'),
      accessNode: owner,
      isDeclaration: false,
      enclosingClassFqn: context.enclosingClassFqn(node),
    }
  }
  if (owner.type === 'scoped_property_access_expression' && isFieldOf(node, owner, 'name')) {
    return {
      kind: 'propertyAccess',
      name: rawName,
      node,
      scope: fieldOf(owner, 'scope'),
      accessNode: owner,
      isDeclaration: false,
      enclosingClassFqn: context.enclosingClassFqn(node),
    }
  }

  // 类常量 / 枚举 case：`Foo::CONST`（无字段，按位置取 scope 与 name）。
  if (owner.type === 'class_constant_access_expression') {
    const scope = owner.namedChildren[0]
    const target = owner.namedChildren[1]
    if (scope === undefined || target === undefined) return undefined
    if (scope.equals(node) || scope.type === 'qualified_name') {
      if (scope.equals(node) || node.text === scope.text) {
        return {
          kind: 'typeReference',
          name: scope.text.replace(/^\s*\\+/, ''),
          node: scope,
          isDeclaration: false,
          enclosingClassFqn: context.enclosingClassFqn(node),
        }
      }
    }
    if (target.equals(node) || node.text === target.text) {
      if (rawName.toLowerCase() === 'class') {
        return {
          kind: 'typeReference',
          name: nameOf(scope),
          node: scope,
          isDeclaration: false,
          enclosingClassFqn: context.enclosingClassFqn(node),
        }
      }
      return {
        kind: 'constantAccess',
        name: rawName,
        node: target,
        scope,
        accessNode: owner,
        isDeclaration: false,
        enclosingClassFqn: context.enclosingClassFqn(node),
      }
    }
    return undefined
  }

  // 构造调用：`new Foo()` / `new $class()`。
  if (owner.type === 'object_creation_expression') {
    const classNode = owner.namedChildren.find((child) => !['arguments', 'anonymous_class'].includes(child.type))
    if (classNode !== undefined && classNode.equals(node)) {
      return {
        kind: 'constructorCall',
        name: rawName,
        node,
        callNode: owner,
        argCount: argumentCountOf(owner),
        isDeclaration: false,
        enclosingClassFqn: context.enclosingClassFqn(node),
      }
    }
  }

  // 函数调用：`helper()` / `Foo\helper()`。
  if (owner.type === 'function_call_expression' && isFieldOf(node, owner, 'function')) {
    if (node.type === 'name' || node.type === 'qualified_name') {
      return {
        kind: 'functionCall',
        name: rawName,
        node,
        callNode: owner,
        argCount: argumentCountOf(owner),
        isDeclaration: false,
        enclosingClassFqn: '',
      }
    }
  }

  // PHP 8 属性：`#[Route('/x')]`。
  if (owner.type === 'attribute') {
    return {
      kind: 'typeReference',
      name: rawName,
      node,
      isDeclaration: false,
      enclosingClassFqn: context.enclosingClassFqn(node),
    }
  }

  // 类型引用：类型表达式、extends/implements、catch、trait use。
  const typeAncestor = ancestorOf(node, TYPE_CONTAINERS)
  if (typeAncestor !== undefined) {
    return {
      kind: 'typeReference',
      name: rawName,
      node,
      isDeclaration: false,
      enclosingClassFqn: context.enclosingClassFqn(node),
    }
  }
  if (ancestorOf(node, TYPE_REFERENCE_PARENTS) !== undefined) {
    return {
      kind: 'typeReference',
      name: rawName,
      node,
      isDeclaration: false,
      enclosingClassFqn: context.enclosingClassFqn(node),
    }
  }
  if (owner.type === 'binary_expression' && fieldOf(owner, 'operator')?.text === 'instanceof'
    && isFieldOf(node, owner, 'right')) {
    return {
      kind: 'typeReference',
      name: rawName,
      node,
      isDeclaration: false,
      enclosingClassFqn: context.enclosingClassFqn(node),
    }
  }

  // 变量（含 `$this`）。
  if (node.type === 'variable_name') {
    return {
      kind: 'variable',
      name: rawName,
      node,
      isDeclaration: false,
      enclosingClassFqn: context.enclosingClassFqn(node),
    }
  }

  // 命名参数标签（`method: 'GET'`）不是常量。
  if (owner.type === 'named_argument' || owner.type === 'argument') return undefined

  // 裸名字在表达式里当常量：`FOO`。
  if (node.type === 'name') {
    return {
      kind: 'constantReference',
      name: rawName,
      node,
      isDeclaration: false,
      enclosingClassFqn: context.enclosingClassFqn(node),
    }
  }

  return undefined
}

/** 节点是否包含光标（供符号范围高亮用）。 */
export function symbolContains(symbol, position) {
  return symbol !== undefined && symbol.node !== undefined && nodeContains(symbol.node, position)
}

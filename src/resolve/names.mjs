/**
 * 名字解析：函数、常量、`self::` / `parent::` / `Foo::` 的作用域类型。
 *
 * PHP 的运行时规则：函数和常量在命名空间里找不到时会回退到全局命名空间；
 * 类名不会回退（无前导反斜杠的类名只在当前命名空间找）。
 */

import { contextOfType, resolveTypeCandidates, typeDeclOf } from './types.mjs'

/** 名字节点的原文。 */
function textOf(node) {
  return String(node?.text ?? '').replace(/^\s*\\+/, '').trim()
}

/** 函数候选 FQN，按查找顺序。 */
export function functionFqnCandidates(context, nameText) {
  const name = String(nameText ?? '').replace(/^\s*\\+/, '').trim()
  if (name === '') return []
  if (nameText.trim().startsWith('\\')) return [name]
  const segments = name.split('\\')
  const alias = context?.uses?.functions?.get(segments[0].toLowerCase())
  if (alias !== undefined && segments.length === 1) return [alias]
  const namespace = context?.namespace ?? ''
  const relative = namespace === '' ? name : `${namespace}\\${name}`
  if (segments.length > 1) return [relative]
  return [relative, name]
}

/** 常量候选 FQN，按查找顺序。 */
export function constantFqnCandidates(context, nameText) {
  const name = String(nameText ?? '').replace(/^\s*\\+/, '').trim()
  if (name === '') return []
  if (nameText.trim().startsWith('\\')) return [name]
  const alias = context?.uses?.consts?.get(name.toLowerCase())
  if (alias !== undefined) return [alias]
  const namespace = context?.namespace ?? ''
  const relative = namespace === '' ? name : `${namespace}\\${name}`
  return [relative, name]
}

/** 解析函数调用；返回 `{ fn, path }`。 */
export function resolveFunction(index, context, nameText) {
  for (const fqn of functionFqnCandidates(context, nameText)) {
    const entries = index.maps.functionsByFqn.get(fqn.toLowerCase())
    if (entries !== undefined && entries.length > 0) return entries[0]
    const external = index.externalFunctionsByFqn?.get(fqn.toLowerCase())
    if (external !== undefined) return external
  }
  return undefined
}

/** 解析裸常量；返回 `{ member, path }`。 */
export function resolveConstant(index, context, nameText) {
  for (const fqn of constantFqnCandidates(context, nameText)) {
    const entries = index.maps.constsByFqn.get(fqn.toLowerCase())
    if (entries !== undefined && entries.length > 0) return entries[0]
    const external = index.externalConstsByFqn?.get(fqn.toLowerCase())
    if (external !== undefined) return external
  }
  return undefined
}

/** 函数名是否内建（PHP 内置函数没有源码可跳）。 */
export function isBuiltinFunction(nameText) {
  const name = String(nameText ?? '').replace(/^\s*\\+/, '')
  return name !== '' && !name.includes('\\') && BUILTIN_FUNCTIONS.has(name.toLowerCase())
}

/** 内建函数名单（只用于悬停提示，不需要完整）。 */
const BUILTIN_FUNCTIONS = new Set([
  'strlen', 'strpos', 'strrpos', 'str_replace', 'strtolower', 'strtoupper', 'ucfirst', 'ucwords',
  'substr', 'trim', 'ltrim', 'rtrim', 'explode', 'implode', 'join', 'sprintf', 'printf', 'vsprintf',
  'array_map', 'array_filter', 'array_merge', 'array_keys', 'array_values', 'array_key_exists',
  'array_push', 'array_pop', 'array_shift', 'array_unshift', 'array_slice', 'array_splice',
  'array_search', 'array_reduce', 'array_unique', 'array_combine', 'array_flip', 'array_sum',
  'count', 'sizeof', 'in_array', 'range', 'sort', 'usort', 'ksort', 'asort', 'current', 'reset',
  'json_encode', 'json_decode', 'file_get_contents', 'file_put_contents', 'fopen', 'fclose',
  'is_array', 'is_string', 'is_int', 'is_float', 'is_bool', 'is_null', 'is_object', 'is_callable',
  'intval', 'floatval', 'strval', 'boolval', 'gettype', 'settype',
  'preg_match', 'preg_match_all', 'preg_replace', 'preg_split', 'preg_quote',
  'date', 'strtotime', 'time', 'microtime', 'date_default_timezone_set', 'mktime', 'checkdate',
  'htmlspecialchars', 'htmlentities', 'nl2br', 'strip_tags', 'urlencode', 'urldecode', 'http_build_query',
  'base64_encode', 'base64_decode', 'md5', 'sha1', 'hash', 'password_hash', 'password_verify',
  'random_bytes', 'random_int', 'uniqid', 'bin2hex', 'spl_object_hash', 'get_class',
  'method_exists', 'property_exists', 'class_exists', 'function_exists', 'interface_exists',
  'trait_exists', 'enum_exists', 'call_user_func', 'call_user_func_array', 'func_get_args',
  'var_dump', 'print_r', 'var_export', 'error_log', 'number_format', 'round', 'floor',
  'ceil', 'abs', 'max', 'min', 'array_column', 'array_diff', 'array_intersect', 'array_fill',
  'compact', 'extract', 'iterator_to_array', 'get_object_vars',
])

/**
 * 解析 `Foo::` / `self::` / `parent::` / `static::` 的作用域类型。
 *
 * @returns {{ type: object, text: string, context: object }|undefined}
 */
export function resolveStaticScopeType(index, context, scopeNode) {
  if (scopeNode === undefined || scopeNode === null) return undefined
  if (scopeNode.type === 'relative_scope') {
    const selfFqn = context?.enclosingClassFqn?.(scopeNode) ?? ''
    const keyword = scopeNode.text.trim().toLowerCase()
    if (keyword === 'self' || keyword === 'static') {
      const type = typeDeclOf(index, selfFqn)
      return type === undefined ? undefined : { type, text: selfFqn, context }
    }
    if (keyword === 'parent') {
      const selfType = typeDeclOf(index, selfFqn)
      const parentFqn = selfType?.extends?.[0] ?? ''
      const type = typeDeclOf(index, parentFqn)
      return type === undefined ? undefined : { type, text: parentFqn, context }
    }
    return undefined
  }
  if (scopeNode.type === 'name' || scopeNode.type === 'qualified_name' || scopeNode.type === 'relative_name') {
    const text = textOf(scopeNode)
    const candidates = resolveTypeCandidates(index, context, text)
    if (candidates.length === 0) return undefined
    return { type: candidates[0], text: candidates[0].fqn, context: contextOfType(index, candidates[0]) }
  }
  if (scopeNode.type === 'variable_name') {
    // `$this::` 是静态访问的常见写法；其它变量交给表达式类型推断。
    if (scopeNode.text.replace(/^\$+/, '') === 'this') {
      const selfFqn = context?.enclosingClassFqn?.(scopeNode) ?? ''
      const type = typeDeclOf(index, selfFqn)
      return type === undefined ? undefined : { type, text: selfFqn, context }
    }
    return undefined
  }
  return undefined
}



/**
 * 服务器日志：只写 stderr。
 *
 * LSP 的 stdout 是 JSON-RPC 帧，任何多余输出都会破坏协议；`dsh-lsp-stdio` 会保留
 * stderr 的尾部用于诊断，所以这里不落盘、不发 `window/logMessage`。
 */

const PREFIX = '[dsh-lsp-php]'

export function logInfo(message) {
  process.stderr.write(`${PREFIX} ${message}\n`)
}

export function logWarn(message) {
  process.stderr.write(`${PREFIX} warn: ${message}\n`)
}

export function logError(message, error) {
  const detail = error === undefined
    ? ''
    : ` (${error instanceof Error ? error.message : String(error)})`
  process.stderr.write(`${PREFIX} error: ${message}${detail}\n`)
}

/** 毫秒数的可读形式，日志里只关心量级。 */
export function msOf(startedAt) {
  return `${Math.round(performance.now() - startedAt)}ms`
}

/**
 * 一个最小的 stdio LSP 客户端，只服务协议 e2e 测试。
 *
 * 负责 Content-Length 分帧、请求 id 关联、服务器 → 客户端请求的兜底应答，
 * 以及在测试失败时把 stderr 尾部带进错误信息。
 */

import { spawn } from 'node:child_process'

/** 等待服务器退出，超时后 SIGKILL。 */
function waitForExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`server did not exit within ${timeoutMs}ms`))
    }, timeoutMs)
    child.once('exit', () => {
      clearTimeout(timer)
      resolve()
    })
  })
}

/**
 * 启动服务器并返回客户端。
 *
 * @param {{ bin: string, cwd: string, env?: Record<string, string> }} options
 */
export async function startClient({ bin, cwd, env = {} }) {
  const child = spawn(process.execPath, [bin, '--stdio'], {
    cwd,
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let buffer = Buffer.alloc(0)
  let stderr = ''
  let nextId = 0
  let exited = false
  const pending = new Map()

  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => {
    stderr += chunk
    if (stderr.length > 200000) stderr = stderr.slice(-200000)
  })
  child.stdout.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk])
    drain()
  })
  child.on('exit', (code, signal) => {
    exited = true
    for (const waiter of pending.values()) {
      waiter.reject(new Error(`server exited code=${code} signal=${signal}\n${stderr}`))
    }
    pending.clear()
  })

  function send(message) {
    if (exited) return
    const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...message }), 'utf8')
    try {
      child.stdin.write(`Content-Length: ${body.length}\r\n\r\n`)
      child.stdin.write(body)
    } catch {
      // 进程已退出：由 exit 事件统一拒绝 pending。
    }
  }

  function drain() {
    for (;;) {
      const headerEnd = buffer.indexOf('\r\n\r\n')
      if (headerEnd < 0) return
      const header = buffer.subarray(0, headerEnd).toString('ascii')
      const match = /Content-Length:\s*(\d+)/i.exec(header)
      if (match === null) {
        buffer = buffer.subarray(headerEnd + 4)
        continue
      }
      const length = Number(match[1])
      if (buffer.length < headerEnd + 4 + length) return
      const body = buffer.subarray(headerEnd + 4, headerEnd + 4 + length).toString('utf8')
      buffer = buffer.subarray(headerEnd + 4 + length)
      let message
      try {
        message = JSON.parse(body)
      } catch {
        continue
      }
      if (message.id !== undefined && (message.result !== undefined || message.error !== undefined)) {
        const waiter = pending.get(message.id)
        if (waiter === undefined) continue
        pending.delete(message.id)
        if (message.error !== undefined) {
          const failure = new Error(message.error.message ?? 'JSON-RPC error')
          failure.code = message.error.code
          waiter.reject(failure)
        } else {
          waiter.resolve(message.result)
        }
        continue
      }
      if (message.id !== undefined) {
        // M0 不期望服务器发请求；兜底应答避免测试挂住。
        send({ id: message.id, result: null })
      }
    }
  }

  function request(method, params, timeoutMs = 15000) {
    const id = ++nextId
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`timeout waiting for ${method}\n${stderr}`))
      }, timeoutMs)
      pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer)
          resolve(value)
        },
        reject: (error) => {
          clearTimeout(timer)
          reject(error)
        },
      })
      send({ id, method, params })
    })
  }

  function notify(method, params) {
    send({ method, params })
  }

  async function shutdown() {
    await request('shutdown', null)
    notify('exit')
    await waitForExit(child, 5000)
  }

  function kill() {
    if (!exited) child.kill('SIGKILL')
  }

  return {
    request,
    notify,
    shutdown,
    kill,
    get stderr() {
      return stderr
    },
    get exitCode() {
      return child.exitCode
    },
    get exited() {
      return exited
    },
  }
}

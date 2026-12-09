import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { cp, mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { startClient } from './helpers/lsp-client.mjs'

const packageRoot = fileURLToPath(new URL('..', import.meta.url))
const bin = join(packageRoot, 'bin', 'dsh-lsp-php.mjs')
const demoRoot = join(packageRoot, 'examples', 'php-web')

/** 工作区快照：相对路径 → mtime:size:sha256（验证索引不往项目里写文件）。 */
async function snapshot(root) {
  const result = new Map()
  async function walk(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const absolute = join(directory, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules') continue
        await walk(absolute)
        continue
      }
      if (!entry.isFile()) continue
      const info = await stat(absolute)
      const hash = createHash('sha256').update(await readFile(absolute)).digest('hex')
      result.set(relative(root, absolute), `${info.mtimeMs}:${info.size}:${hash}`)
    }
  }
  await walk(root)
  return result
}

/** 在文件里找第 n 次出现的 needle，返回 1 基行号与 0 基字符位置（默认落在第二个字符上）。 */
async function locate(root, relPath, needle, occurrence = 1, offset = 1) {
  const lines = (await readFile(join(root, relPath), 'utf8')).split('\n')
  let seen = 0
  for (let line = 0; line < lines.length; line += 1) {
    let index = -1
    while ((index = lines[line].indexOf(needle, index + 1)) >= 0) {
      seen += 1
      if (seen !== occurrence) continue
      return { line, character: index + offset }
    }
  }
  throw new Error(`needle not found: ${relPath} ${needle}`)
}

test('stdio 协议：握手、能力、定义/引用/实现/悬停、索引落盘、工作区零写入', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-lsp-php-ws-'))
  const indexDir = await mkdtemp(join(tmpdir(), 'dsh-lsp-php-index-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  t.after(() => rm(indexDir, { recursive: true, force: true }))
  await cp(demoRoot, workspace, { recursive: true })

  const before = await snapshot(workspace)
  const client = await startClient({ bin, cwd: packageRoot })
  t.after(() => client.kill())
  t.after(() => client.kill())

  const rootUri = pathToFileURL(workspace).href
  const initialized = await client.request('initialize', {
    processId: null,
    rootUri,
    workspaceFolders: [{ uri: rootUri, name: 'workspace' }],
    capabilities: {
      general: { positionEncodings: ['utf-16'] },
      workspace: { workspaceFolders: true, configuration: true },
    },
    initializationOptions: { indexDir },
  })
  assert.equal(initialized.capabilities.positionEncoding, 'utf-16')
  assert.equal(initialized.capabilities.textDocumentSync.openClose, true)
  assert.equal(initialized.capabilities.textDocumentSync.change, 1)
  assert.equal(initialized.capabilities.definitionProvider, true)
  assert.equal(initialized.capabilities.referencesProvider, true)
  assert.equal(initialized.capabilities.implementationProvider, true)
  assert.equal(initialized.capabilities.hoverProvider, true)
  assert.equal(initialized.serverInfo.name, 'dsh-lsp-php')
  client.notify('initialized', {})

  const serviceFile = join(workspace, 'src', 'Service', 'OrderService.php')
  const serviceText = await readFile(serviceFile, 'utf8')
  const serviceUri = pathToFileURL(serviceFile).href
  client.notify('textDocument/didOpen', {
    textDocument: { uri: serviceUri, languageId: 'php', version: 1, text: serviceText },
  })

  // 接口方法调用 → 接口声明
  const callPosition = await locate(workspace, 'src/Service/OrderService.php', '$this->repository->all()', 1, 19)
  const definition = await client.request('textDocument/definition', { textDocument: { uri: serviceUri }, position: callPosition })
  assert.equal(Array.isArray(definition), true)
  assert.equal(definition.length, 1)
  assert.match(definition[0].uri, /OrderRepositoryInterface\.php$/)
  assert.equal(definition[0].range.start.line, 18)

  const hover = await client.request('textDocument/hover', { textDocument: { uri: serviceUri }, position: callPosition })
  assert.equal(hover.contents.kind, 'markdown')
  assert.match(hover.contents.value, /function all\(\): array/)
  assert.match(hover.contents.value, /App\\Repository\\OrderRepositoryInterface::all/)

  const references = await client.request('textDocument/references', {
    textDocument: { uri: serviceUri },
    position: callPosition,
    context: { includeDeclaration: true },
  })
  assert.equal(Array.isArray(references), true)
  assert.equal(references.length >= 2, true)
  assert.equal(references.some((location) => /InMemoryOrderRepository\.php$/.test(location.uri)), false)

  // 实现：接口方法 → 实现类方法
  const interfaceFile = join(workspace, 'src', 'Repository', 'OrderRepositoryInterface.php')
  const interfaceText = await readFile(interfaceFile, 'utf8')
  const interfaceUri = pathToFileURL(interfaceFile).href
  client.notify('textDocument/didOpen', {
    textDocument: { uri: interfaceUri, languageId: 'php', version: 1, text: interfaceText },
  })
  const declarationPosition = await locate(workspace, 'src/Repository/OrderRepositoryInterface.php', 'public function all()', 1, 18)
  const implementation = await client.request('textDocument/implementation', {
    textDocument: { uri: interfaceUri },
    position: declarationPosition,
  })
  assert.equal(Array.isArray(implementation), true)
  assert.equal(implementation.length, 1)
  assert.match(implementation[0].uri, /InMemoryOrderRepository\.php$/)

  client.notify('textDocument/didClose', { textDocument: { uri: serviceUri } })
  client.notify('textDocument/didClose', { textDocument: { uri: interfaceUri } })
  await client.shutdown()
  assert.equal(client.exitCode, 0)

  const after = await snapshot(workspace)
  assert.deepEqual([...after.keys()].sort(), [...before.keys()].sort())
  assert.deepEqual(after, before)
  const indexEntries = await readdir(join(indexDir, (await readdir(indexDir))[0]))
  assert.equal(indexEntries.includes('index.json.gz'), true)
  assert.equal(indexEntries.includes('manifest.json'), true)
})

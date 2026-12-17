import test from 'node:test'
import assert from 'node:assert/strict'
import { cp, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { indexDirFor, normalizeOptions } from '../src/config.mjs'
import { createService } from '../src/service.mjs'

const demoRoot = fileURLToPath(new URL('../examples/php-web', import.meta.url))

/** 文件里的第 n 次 needle → LSP 位置。 */
async function at(root, relPath, needle, occurrence = 1, offset = 0) {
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
  throw new Error(`needle not found: ${relPath} ${needle}#${occurrence}`)
}

/** 位置 → `文件名:行` 文本，便于断言。 */
function describe(location) {
  return `${decodeURIComponent(location.uri.split('/').pop())}:${location.range.start.line + 1}`
}

async function setup(t) {
  const base = await mkdtemp(join(tmpdir(), 'dsh-lsp-php-refresh-'))
  const workspace = join(base, 'workspace')
  await cp(demoRoot, workspace, { recursive: true })
  t.after(() => rm(base, { recursive: true, force: true }))
  const rootUri = pathToFileURL(workspace).href
  const config = normalizeOptions({ indexDir: join(base, 'index') })
  const service = createService({
    rootPath: workspace,
    rootUri,
    indexDir: indexDirFor(config, workspace, rootUri),
    config,
    documents: undefined,
  })
  await service.warmUp()
  // warmUp 触发的后台刷新先吸收掉，接下来的变更必须由查询自己核对。
  await service.refreshNow()
  t.after(() => service.dispose())
  return { workspace, service }
}

test('查询前增量刷新：切分支导致接口声明换行后，定义和引用使用新行号', async (t) => {
  const { workspace, service } = await setup(t)
  const callFile = join(workspace, 'src/Service/OrderService.php')
  const interfaceFile = join(workspace, 'src/Repository/OrderRepositoryInterface.php')
  const position = await at(workspace, 'src/Service/OrderService.php', '$this->repository->all()', 1, 19)
  const textDocument = { uri: pathToFileURL(callFile).href }

  const before = await service.definition({ textDocument, position })
  assert.match(describe(before[0]), /^OrderRepositoryInterface\.php:\d+$/)
  const oldLine = before[0].range.start.line
  const mapsBefore = service.index.maps
  await service.definition({ textDocument, position })
  assert.equal(service.index.maps, mapsBefore, '未变化的查询不重建索引映射')

  // 在 PHP 开标签后插入注释，模拟切分支后接口方法被挪到另一个行号。
  const original = await readFile(interfaceFile, 'utf8')
  const lines = original.split('\n')
  const oldInfo = await stat(interfaceFile)
  await writeFile(interfaceFile, [lines[0], ...Array(5).fill('// shifted by a branch switch'), ...lines.slice(1)].join('\n'))
  const newTime = new Date(oldInfo.mtimeMs + 2000)
  await utimes(interfaceFile, newTime, newTime)
  const newLine = oldLine + 5

  const definition = await service.definition({ textDocument, position })
  assert.equal(definition[0].range.start.line, newLine, '定义跳到新分支的真正行号')
  const references = await service.references({
    textDocument,
    position,
    context: { includeDeclaration: true },
  })
  assert.ok(references.some((entry) => entry.range.start.line === newLine
    && /OrderRepositoryInterface\.php$/.test(entry.uri)), '引用里的声明位置也更新')
  assert.ok(!references.some((entry) => entry.range.start.line === oldLine
    && /OrderRepositoryInterface\.php$/.test(entry.uri)), '不再返回旧分支的声明行')
  assert.notEqual(service.index.maps, mapsBefore, '有变化才重建索引映射')
})

test('查询前增量刷新：新增和删除 PHP 文件自动进入或离开索引', async (t) => {
  const { workspace, service } = await setup(t)
  const callFile = join(workspace, 'src/Service/OrderService.php')
  const textDocument = { uri: pathToFileURL(callFile).href }
  const position = await at(workspace, 'src/Service/OrderService.php', '$this->repository->all()', 1, 19)
  const addedPath = join(workspace, 'src/Service/Added.php')
  const addedKey = 'src/Service/Added.php'

  await writeFile(addedPath, '<?php\nnamespace App\\Service;\nfinal class Added { public function ping(): string { return "pong"; } }\n')
  await service.definition({ textDocument, position })
  assert.ok(service.index.files[addedKey] !== undefined, '新文件由查询前的刷新加入索引')

  await rm(addedPath)
  await service.definition({ textDocument, position })
  assert.equal(service.index.files[addedKey], undefined, '删除的文件由查询前的刷新移出索引')
  assert.equal(service.index.stats.fileCount, 23)
})

test('查询前增量刷新：vendor 外部源码换行后定义使用新行号', async (t) => {
  const { workspace, service } = await setup(t)
  const callFile = join(workspace, 'src/Domain/Order.php')
  const moneyFile = join(workspace, 'vendor/acme/money/src/Money.php')
  const position = await at(workspace, 'src/Domain/Order.php', 'Money::zero', 1, 7)
  const textDocument = { uri: pathToFileURL(callFile).href }

  const before = await service.definition({ textDocument, position })
  assert.match(before[0].uri, /Money\.php$/)
  const oldLine = before[0].range.start.line

  const lines = (await readFile(moneyFile, 'utf8')).split('\n')
  const oldInfo = await stat(moneyFile)
  await writeFile(moneyFile, [lines[0], ...Array(5).fill('// shifted by a dependency update'), ...lines.slice(1)].join('\n'))
  const newTime = new Date(oldInfo.mtimeMs + 2000)
  await utimes(moneyFile, newTime, newTime)

  const after = await service.definition({ textDocument, position })
  assert.equal(after[0].range.start.line, oldLine + 5, '外部源码变动后不需要手动刷新')
  assert.match(after[0].uri, /Money\.php$/)
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadComposer, locateClassFiles } from '../src/external/composer.mjs'

const packageRoot = fileURLToPath(new URL('..', import.meta.url))
const demoRoot = join(packageRoot, 'examples', 'php-web')

test('loadComposer：composer.json 与 vendor/composer 自动加载文件合并', async () => {
  const composer = await loadComposer(demoRoot)
  assert.equal(composer.loaded, true)
  assert.equal(composer.psr4[0].prefix, 'Acme\\Money\\')
  assert.equal(composer.classmap.get('Acme\\Money\\Money'), join(demoRoot, 'vendor/acme/money/src/Money.php'))
  assert.equal(composer.files.some((file) => file.endsWith('vendor/acme/money/src/helpers.php')), true)
  assert.equal(composer.files.some((file) => file.endsWith('src/Support/helpers.php')), true)
})

test('locateClassFiles：classmap 优先，其次最长 PSR-4 前缀', async () => {
  const composer = await loadComposer(demoRoot)
  assert.deepEqual(locateClassFiles(composer, 'Acme\\Money\\Money'), [join(demoRoot, 'vendor/acme/money/src/Money.php')])
  const service = locateClassFiles(composer, 'App\\Service\\OrderService')
  assert.deepEqual(service, [join(demoRoot, 'src/Service/OrderService.php')])
  assert.deepEqual(locateClassFiles(composer, 'App\\No\\SuchClass'), [join(demoRoot, 'src/No/SuchClass.php')])
  assert.deepEqual(locateClassFiles(composer, ''), [])
})

test('loadComposer：没有 composer.json 的项目返回 loaded=false', async () => {
  const composer = await loadComposer(join(packageRoot, 'test', 'fixtures'))
  assert.equal(composer.loaded, false)
  assert.deepEqual(locateClassFiles(composer, 'App\\Foo'), [])
})

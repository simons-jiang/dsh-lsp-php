import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { extractFile } from '../src/index/parse.mjs'

const packageRoot = fileURLToPath(new URL('..', import.meta.url))
const demoRoot = join(packageRoot, 'examples', 'php-web')

/** 递归列出 PHP 文件。 */
async function phpFiles(directory) {
  const found = []
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const absolute = join(directory, entry.name)
    if (entry.isDirectory()) {
      found.push(...await phpFiles(absolute))
      continue
    }
    if (entry.name.endsWith('.php')) found.push(absolute)
  }
  return found
}

test('示例项目：全部 PHP 文件都能被语法解析（PHP 8.2 + 混合 HTML）', async () => {
  const files = await phpFiles(demoRoot)
  assert.equal(files.length >= 20, true)
  for (const file of files) {
    const text = await readFile(file, 'utf8')
    const record = await extractFile(text, file.slice(demoRoot.length + 1).split('\\').join('/'))
    assert.equal(record.hasError, false, `parse error in ${file}`)
  }
})

test('示例项目：路由/控制器/服务/仓储形成可导航的引用图', async () => {
  const controller = await extractFile(await readFile(join(demoRoot, 'src/Controller/OrderController.php'), 'utf8'), 'x.php')
  const service = await extractFile(await readFile(join(demoRoot, 'src/Service/OrderService.php'), 'utf8'), 'x.php')
  assert.equal(controller.classes[0].name, 'OrderController')
  assert.equal(controller.classes[0].implements.length, 0)
  assert.equal(controller.uses.classes.some((entry) => entry.fqn === 'App\\Service\\OrderService'), true)
  assert.equal(service.classes[0].traits.includes('App\\Support\\Loggable'), true)
  assert.equal(service.classes[0].members.some((member) => member.name === 'repository' && member.promoted === true), true)
})

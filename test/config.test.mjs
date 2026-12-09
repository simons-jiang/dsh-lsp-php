import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DEFAULT_EXCLUDES,
  defaultIndexRoot,
  indexDirFor,
  normalizeOptions,
  rootPathOf,
  workspaceFolderUri,
  workspaceIdOf,
} from '../src/config.mjs'

test('normalizeOptions：默认值、扩展名、非法值回退', async (t) => {
  const indexDir = await mkdtemp(join(tmpdir(), 'dsh-lsp-php-config-'))
  t.after(() => rm(indexDir, { recursive: true, force: true }))

  const defaults = normalizeOptions(undefined)
  assert.equal(defaults.indexDir, defaultIndexRoot())
  assert.equal(defaults.maxResults, 2000)
  assert.equal(defaults.maxFileBytes, 2000000)
  assert.equal(defaults.composer, true)
  assert.equal(defaults.extensions.includes('.php'), true)
  assert.equal(defaults.excludes.has('vendor'), true)
  assert.equal(defaults.excludes.has('.git'), true)

  const custom = normalizeOptions({
    indexDir,
    excludes: ['tmp-custom', '  ', 'generated'],
    extensions: ['PHP', 'phtml', '.inc'],
    maxResults: 0,
    maxFileBytes: 999999999,
    timeoutMs: 'abc',
    composer: false,
  })
  assert.equal(custom.indexDir, indexDir)
  assert.equal(custom.excludes.has('tmp-custom'), true)
  assert.equal(custom.excludes.has('generated'), true)
  assert.equal(custom.excludes.has(' '), false)
  assert.deepEqual(custom.extensions, ['.php', '.phtml', '.inc'])
  // 非法/越界值回退到默认值。
  assert.equal(custom.maxResults, 2000)
  assert.equal(custom.maxFileBytes, 2000000)
  assert.equal(custom.timeoutMs, 5000)
  assert.equal(custom.composer, false)

  const relative = normalizeOptions({ indexDir: 'relative/path' })
  assert.equal(relative.indexDir, defaultIndexRoot())
  assert.equal(DEFAULT_EXCLUDES.includes('storage'), true)
})

test('工作区根与索引目录：索引绝不落在工作区内', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-lsp-php-root-'))
  const indexInside = join(root, '.dsh-index')
  t.after(() => rm(root, { recursive: true, force: true }))

  const rootUri = `file://${root}`
  assert.equal(workspaceIdOf(rootUri).length, 16)
  assert.equal(rootPathOf(rootUri), root)
  assert.equal(rootPathOf('untitled:foo'), '')
  assert.equal(rootPathOf(''), '')

  const config = normalizeOptions({ indexDir: indexInside })
  const directory = indexDirFor(config, root, rootUri)
  assert.equal(directory.startsWith(root), false)
  assert.equal(directory.startsWith(defaultIndexRoot()), true)

  const outside = join(root, '..', 'cache-index')
  const outsideDir = indexDirFor(normalizeOptions({ indexDir: outside }), root, rootUri)
  assert.equal(outsideDir, join(outside, workspaceIdOf(rootUri)))
})

test('workspaceFolderUri：rootUri 优先，其次 workspaceFolders', () => {
  assert.equal(workspaceFolderUri({ rootUri: 'file:///a' }), 'file:///a')
  assert.equal(workspaceFolderUri({
    rootUri: null,
    workspaceFolders: [{ uri: 'file:///b', name: 'b' }, { uri: 'file:///c', name: 'c' }],
  }), 'file:///b')
  assert.equal(workspaceFolderUri(undefined), '')
})

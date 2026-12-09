/**
 * 基准测试：生成一个合成 PHP 项目，测冷索引、暖启动、索引体积与查询延迟。
 *
 *   node tools/bench.mjs [--files 1000] [--dir /tmp/dsh-lsp-php-bench]
 */

import { mkdir, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { indexDirFor, normalizeOptions } from '../src/config.mjs'
import { createService } from '../src/service.mjs'

/** 参数解析。 */
function argument(name, fallback) {
  const index = process.argv.indexOf(`--${name}`)
  return index < 0 ? fallback : process.argv[index + 1]
}

const files = Number(argument('files', '1000'))
const base = argument('dir', join(tmpdir(), 'dsh-lsp-php-bench'))

/** 生成第 n 个文件。 */
function sourceOf(index) {
  const name = `Service${index}`
  const previous = index === 0 ? 'BaseService' : `Service${index - 1}`
  return `<?php

declare(strict_types=1);

namespace App\\Bench;

use App\\BaseService;
use App\\Domain\\Entity${index};
use App\\Domain\\Repository${index};

/**
 * 基准测试用的服务类 ${index}。
 */
final class ${name} extends ${previous}
{
    /** @var Repository${index} */
    private Repository${index} $repository;

    public function __construct(Repository${index} $repository)
    {
        $this->repository = $repository;
    }

    /**
     * 查找实体。
     *
     * @param int $id 主键
     * @return Entity${index}|null
     */
    public function find(int $id): ?Entity${index}
    {
        $entity = $this->repository->find($id);
        $this->log(\"find {\$id}\");

        return $entity;
    }

    /**
     * @return Entity${index}[]
     */
    public function all(): array
    {
        return $this->repository->all();
    }

    public function save(Entity${index} $entity): void
    {
        $this->repository->save($entity);
    }

    protected function log(string $message): void
    {
        error_log($message);
    }
}
`
}

/** 生成实体/仓储/接口文件。 */
function domainFiles() {
  const result = []
  for (let index = 0; index < files; index += 1) {
    result.push([`src/Domain/Entity${index}.php`, `<?php\n\nnamespace App\\Domain;\n\n/** 实体 ${index}。 */\nfinal class Entity${index}\n{\n    public function __construct(private readonly int $id)\n    {\n    }\n\n    public function id(): int\n    {\n        return $this->id;\n    }\n}\n`])
    result.push([`src/Domain/Repository${index}.php`, `<?php\n\nnamespace App\\Domain;\n\n/** 仓储 ${index}。 */\ninterface Repository${index}\n{\n    public function find(int $id): ?Entity${index};\n\n    /** @return Entity${index}[] */\n    public function all(): array;\n\n    public function save(Entity${index} $entity): void;\n}\n`])
  }
  return result
}

async function generate() {
  await rm(base, { recursive: true, force: true })
  await mkdir(join(base, 'src', 'Bench'), { recursive: true })
  await mkdir(join(base, 'src', 'Domain'), { recursive: true })
  await writeFile(join(base, 'composer.json'), JSON.stringify({
    name: 'bench/php-project',
    autoload: { 'psr-4': { 'App\\': 'src/' } },
  }, null, 2))
  await writeFile(join(base, 'src/BaseService.php'), `<?php\n\nnamespace App;\n\nabstract class BaseService\n{\n}\n`)
  const domain = domainFiles()
  for (const [path, content] of domain) await writeFile(join(base, path), content)
  for (let index = 0; index < files; index += 1) {
    await writeFile(join(base, `src/Bench/Service${index}.php`), sourceOf(index))
  }
}

/** 单轮查询计时。 */
async function timeQueries(service, workspace, relPath, needle, offset) {
  const { readFile } = await import('node:fs/promises')
  const lines = (await readFile(join(workspace, relPath), 'utf8')).split('\n')
  let position
  for (let line = 0; line < lines.length; line += 1) {
    const index = lines[line].indexOf(needle)
    if (index >= 0) {
      position = { line, character: index + offset }
      break
    }
  }
  const uri = pathToFileURL(join(workspace, relPath)).href
  const textDocument = { uri }
  const timings = {}
  for (const [name, call] of Object.entries({
    definition: () => service.definition({ textDocument, position }),
    references: () => service.references({ textDocument, position, context: { includeDeclaration: true } }),
    hover: () => service.hover({ textDocument, position }),
    implementation: () => service.implementation({ textDocument, position }),
  })) {
    const started = performance.now()
    await call()
    timings[name] = Math.round(performance.now() - started)
  }
  return timings
}

await generate()
const workspace = base
const indexRoot = join(tmpdir(), 'dsh-lsp-php-bench-index')
await rm(indexRoot, { recursive: true, force: true })

const rootUri = pathToFileURL(workspace).href
const coldConfig = normalizeOptions({ indexDir: indexRoot, refreshIntervalMs: 600000 })
const coldIndexDir = indexDirFor(coldConfig, workspace, rootUri)
const cold = createService({ rootPath: workspace, rootUri, indexDir: coldIndexDir, config: coldConfig, documents: undefined })
const coldStarted = performance.now()
await cold.warmUp()
const coldMs = Math.round(performance.now() - coldStarted)
await cold.refreshNow()

const workspaceId = (coldIndexDir.split('/').pop())
const indexFile = join(coldIndexDir, 'index.json.gz')
const indexInfo = await stat(indexFile)
const indexRaw = (await import('node:fs/promises')).readFile(indexFile).then(async (buffer) => (await import('node:zlib')).gunzipSync(buffer).length)
const targetFile = `src/Bench/Service${files - 1}.php`
const rssCold = process.memoryUsage().rss
const timings = await timeQueries(cold, workspace, targetFile, '$this->repository->find', 19)
const rssAfterQueries = process.memoryUsage().rss
cold.dispose()

const warmConfig = normalizeOptions({ indexDir: indexRoot, refreshIntervalMs: 600000 })
const warm = createService({ rootPath: workspace, rootUri, indexDir: coldIndexDir, config: warmConfig, documents: undefined })
const warmStarted = performance.now()
await warm.warmUp()
const warmMs = Math.round(performance.now() - warmStarted)
await warm.refreshNow()
const warmTimings = await timeQueries(warm, workspace, targetFile, '$this->repository->find', 19)
const stats = warm.index.stats
warm.dispose()

console.log(JSON.stringify({
  files,
  workspace,
  indexDir: coldIndexDir,
  indexBytes: indexInfo.size,
  indexRawBytes: await indexRaw,
  coldMs,
  warmMs,
  rssColdMb: Math.round(rssCold / 1024 / 1024),
  rssAfterQueriesMb: Math.round(rssAfterQueries / 1024 / 1024),
  stats,
  timings,
  warmTimings,
}, null, 2))

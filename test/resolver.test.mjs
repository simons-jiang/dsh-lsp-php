import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { indexDirFor, normalizeOptions } from '../src/config.mjs'
import { createService } from '../src/service.mjs'

const packageRoot = fileURLToPath(new URL('..', import.meta.url))
const demoRoot = join(packageRoot, 'examples', 'php-web')

/** 工作区快照：相对路径 → mtime:size:sha256。 */
async function snapshot(root) {
  const result = new Map()
  async function walk(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const absolute = join(directory, entry.name)
      if (entry.isDirectory()) {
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
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-lsp-php-resolver-'))
  const indexRoot = await mkdtemp(join(tmpdir(), 'dsh-lsp-php-index-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  t.after(() => rm(indexRoot, { recursive: true, force: true }))
  await cp(demoRoot, workspace, { recursive: true })
  const rootUri = pathToFileURL(workspace).href
  const config = normalizeOptions({ indexDir: indexRoot })
  const service = createService({
    rootPath: workspace,
    rootUri,
    indexDir: indexDirFor(config, workspace, rootUri),
    config,
    documents: undefined,
  })
  await service.warmUp()
  // 吸收 warmUp 触发的后台刷新，避免测试结束时还有写盘任务。
  await service.refreshNow()
  return { workspace, indexRoot, service, config }
}

/** 一次查询。 */
async function query(service, root, relPath, position) {
  const uri = pathToFileURL(join(root, relPath)).href
  const textDocument = { uri }
  return {
    definition: await service.definition({ textDocument, position }),
    references: await service.references({ textDocument, position, context: { includeDeclaration: true } }),
    implementation: await service.implementation({ textDocument, position }),
    hover: await service.hover({ textDocument, position }),
  }
}

test('索引：覆盖工作区、跳过 vendor 但按 Composer 收外部闭包', async (t) => {
  const { service, workspace, indexRoot } = await setup(t)
  const stats = service.index.stats
  assert.equal(stats.fileCount, 23)
  assert.equal(service.index.files['vendor/acme/money/src/Money.php'], undefined)
  assert.equal(service.index.externalByFqn.has('acme\\money\\money'), true)
  assert.equal(service.index.externalFunctionsByFqn.has('acme\\money\\money_from_yuan'), true)
  assert.equal(service.index.externalFunctionsByFqn.has('app\\support\\money'), false)

  // 索引落在指定目录（工作区外），且体积受控。
  const workspaceId = (await readdir(indexRoot))[0]
  const indexFile = join(indexRoot, workspaceId, 'index.json.gz')
  const info = await stat(indexFile)
  assert.equal(info.size > 0, true)
  assert.equal(info.size < 120 * 1024, true, `index too large: ${info.size}`)
  // 工作区里没有生成任何索引文件。
  const files = await readdir(workspace, { recursive: true })
  assert.equal(files.some((file) => file.endsWith('index.json.gz')), false)
})

test('定义：接口方法、实现类、Trait、枚举 case、属性', async (t) => {
  const { service, workspace } = await setup(t)

  const call = await query(service, workspace, 'src/Service/OrderService.php', await at(workspace, 'src/Service/OrderService.php', '$this->repository->all()', 1, 19))
  assert.equal(describe(call.definition[0]), 'OrderRepositoryInterface.php:19')

  const traitUse = await query(service, workspace, 'src/Repository/InMemoryOrderRepository.php', await at(workspace, 'src/Repository/InMemoryOrderRepository.php', 'use Loggable;', 1, 4))
  assert.equal(describe(traitUse.definition[0]), 'Loggable.php:10')

  const enumCase = await query(service, workspace, 'src/Domain/OrderStatus.php', await at(workspace, 'src/Domain/OrderStatus.php', 'case Pending', 1, 5))
  assert.equal(describe(enumCase.definition[0]), 'OrderStatus.php:12')
  assert.match(enumCase.hover.contents.value, /case Pending = 'pending'/)
  assert.equal(enumCase.references.length > 5, true)

  const property = await query(service, workspace, 'src/Service/OrderService.php', await at(workspace, 'src/Service/OrderService.php', '$this->repository->all()', 1, 8))
  assert.equal(describe(property.definition[0]), 'OrderService.php:19')
  assert.match(property.hover.contents.value, /public OrderRepositoryInterface \$repository/)
})

test('定义：外部类型、静态调用、@var 模板、链式返回值', async (t) => {
  const { service, workspace } = await setup(t)

  // `use Acme\Money\Money;` → vendor 里的类。
  const imported = await query(service, workspace, 'src/Domain/OrderItem.php', await at(workspace, 'src/Domain/OrderItem.php', 'use Acme\\Money\\Money;', 1, 5))
  assert.match(imported.definition[0].uri, /vendor\/acme\/money\/src\/Money\.php$/)

  // `Money::zero(...)` 静态调用 → 外部类 + 方法。
  const staticCall = await query(service, workspace, 'src/Domain/Order.php', await at(workspace, 'src/Domain/Order.php', 'Money::zero', 1, 7))
  assert.match(staticCall.definition[0].uri, /Money\.php$/)
  assert.match(staticCall.hover.contents.value, /public static function zero/)

  // 模板里的 `@var Order $order`，链式调用 `$order->total()`。
  const template = await query(service, workspace, 'templates/home.php', await at(workspace, 'templates/home.php', '$order->total()', 1, 8))
  assert.equal(describe(template.definition[0]), 'Order.php:53')

  // `$order->total()->cents()` 的返回类型来自外部 Money（docblock 与原生返回类型）。
  const chained = await query(service, workspace, 'templates/home.php', await at(workspace, 'templates/home.php', '->cents()', 1, 2))
  assert.match(chained.definition[0].uri, /Money\.php$/)
  assert.match(chained.hover.contents.value, /public function cents\(\): int/)

  // 模板 foreach 的元素类型：`@var Order[]` / `@return OrderItem[]` 推到 `$item`。
  const itemMethod = await query(service, workspace, 'templates/order.php', await at(workspace, 'templates/order.php', '$item->sku()', 1, 8))
  assert.equal(describe(itemMethod.definition[0]), 'OrderItem.php:21')

  const subtotal = await query(service, workspace, 'src/Domain/Order.php', await at(workspace, 'src/Domain/Order.php', '$item->subtotal()', 1, 8))
  assert.equal(describe(subtotal.definition[0]), 'OrderItem.php:36')

  const statusLabel = await query(service, workspace, 'templates/orders.php', await at(workspace, 'templates/orders.php', '$order->status()->label()', 1, 8))
  assert.equal(describe(statusLabel.definition[0]), 'Order.php:35')

  // 外部函数（autoload files）。
  const fn = await query(service, workspace, 'templates/home.php', await at(workspace, 'templates/home.php', 'money(', 1, 0))
  assert.equal(describe(fn.definition[0]), 'helpers.php:28')
  assert.match(fn.hover.contents.value, /function money\(int \$cents, string \$currency = 'CNY'\)/)
})

test('定义：@mixin / @method / @property 文档块', async (t) => {
  const { service, workspace } = await setup(t)
  await writeFile(join(workspace, 'src/Domain/MixinQuery.php'), `<?php
namespace App\\Domain;

trait MixinConditions
{
    /** @return $this */
    public function whereMixin(string $column): self
    {
        return $this;
    }
}

class MixinQuery
{
    use MixinConditions;
}
`)
  await writeFile(join(workspace, 'src/Domain/MixinModel.php'), `<?php
namespace App\\Domain;

/**
 * @mixin MixinQuery
 * @method static MixinQuery virtualQuery(string $name)
 * @property-read MixinQuery $builder
 * @property string|null $label
 */
class MixinModel
{
}
`)
  await writeFile(join(workspace, 'src/Domain/MixinUse.php'), `<?php
namespace App\\Domain;

final class MixinUse
{
    public function run(MixinModel $model): void
    {
        MixinModel::whereMixin('id')->whereMixin('name');
        MixinModel::virtualQuery('id');
        $model->builder;
        $model->label;
    }
}
`)
  await service.refreshNow()

  const methodLine = (await at(workspace, 'src/Domain/MixinQuery.php', 'function whereMixin', 1, 0)).line + 1
  const classLine = (await at(workspace, 'src/Domain/MixinModel.php', 'class MixinModel', 1, 0)).line + 1
  const first = await query(service, workspace, 'src/Domain/MixinUse.php', await at(workspace, 'src/Domain/MixinUse.php', 'MixinModel::whereMixin', 1, 15))
  assert.equal(describe(first.definition[0]), `MixinQuery.php:${methodLine}`)

  const chained = await query(service, workspace, 'src/Domain/MixinUse.php', await at(workspace, 'src/Domain/MixinUse.php', '->whereMixin', 1, 5))
  assert.equal(describe(chained.definition[0]), `MixinQuery.php:${methodLine}`)

  const virtual = await query(service, workspace, 'src/Domain/MixinUse.php', await at(workspace, 'src/Domain/MixinUse.php', 'MixinModel::virtualQuery', 1, 14))
  assert.equal(describe(virtual.definition[0]), `MixinModel.php:${classLine}`)
  assert.match(virtual.hover.contents.value, /static function virtualQuery\(string \$name\)/)
  assert.match(virtual.hover.contents.value, /MixinQuery/)

  const property = await query(service, workspace, 'src/Domain/MixinUse.php', await at(workspace, 'src/Domain/MixinUse.php', '$model->builder', 1, 9))
  assert.equal(describe(property.definition[0]), `MixinModel.php:${classLine}`)
  assert.match(property.hover.contents.value, /MixinQuery \$builder/)

  const documentedProperty = await query(service, workspace, 'src/Domain/MixinUse.php', await at(workspace, 'src/Domain/MixinUse.php', '$model->label', 1, 9))
  assert.equal(describe(documentedProperty.definition[0]), `MixinModel.php:${classLine}`)
  assert.match(documentedProperty.hover.contents.value, /string\|null \$label/)
})

test('定义：ThinkPHP 风格的 __call / __callStatic 链式转发', async (t) => {
  const { service, workspace } = await setup(t)
  await mkdir(join(workspace, 'src/Framework'), { recursive: true })
  await writeFile(join(workspace, 'src/Framework/ThinkQuery.php'), `<?php
namespace App\\Framework;

trait ThinkWhereQuery
{
    /** @return $this */
    public function where($field, $op = null, $condition = null)
    {
        return $this;
    }

    /** @return $this */
    public function whereExists($condition)
    {
        return $this;
    }

    /** @return $this */
    public function whereNotExists($condition)
    {
        return $this;
    }
}

class ThinkBaseQuery
{
    use ThinkWhereQuery;
}
`)
  await writeFile(join(workspace, 'src/Framework/ThinkModel.php'), `<?php
namespace App\\Framework;

trait ThinkDbConnect
{
    public static function __callStatic($method, $args)
    {
        $model = new static();
        $db = $model->db();
        return call_user_func_array([$db, $method], $args);
    }

    public function __call($method, $args)
    {
        return call_user_func_array([$this->db(), $method], $args);
    }

    public function db(): ThinkBaseQuery
    {
        return new ThinkBaseQuery();
    }
}

abstract class ThinkModel
{
    use ThinkDbConnect;
}
`)
  await writeFile(join(workspace, 'src/Domain/ThinkCustomerModel.php'), `<?php
namespace App\\Domain;

use App\\Framework\\ThinkModel;

class ThinkCustomerModel extends ThinkModel
{
}
`)
  await writeFile(join(workspace, 'src/Domain/ThinkUse.php'), `<?php
namespace App\\Domain;

final class ThinkUse
{
    public function run(): void
    {
        ThinkCustomerModel::where('reception', '投流')
            ->whereExists(function ($query): void {
                $query->whereRaw('x = 1');
            })
            ->whereNotExists(function ($query): void {
                $query->whereRaw('y = 1');
            });
    }
}
`)
  await service.refreshNow()

  const whereLine = (await at(workspace, 'src/Framework/ThinkQuery.php', 'function where(', 1, 0)).line + 1
  const existsLine = (await at(workspace, 'src/Framework/ThinkQuery.php', 'function whereExists', 1, 0)).line + 1
  const notExistsLine = (await at(workspace, 'src/Framework/ThinkQuery.php', 'function whereNotExists', 1, 0)).line + 1
  const whereCall = await query(service, workspace, 'src/Domain/ThinkUse.php', await at(workspace, 'src/Domain/ThinkUse.php', 'ThinkCustomerModel::where', 1, 21))
  assert.equal(describe(whereCall.definition[0]), `ThinkQuery.php:${whereLine}`)
  const existsCall = await query(service, workspace, 'src/Domain/ThinkUse.php', await at(workspace, 'src/Domain/ThinkUse.php', '->whereExists', 1, 4))
  assert.equal(describe(existsCall.definition[0]), `ThinkQuery.php:${existsLine}`)
  const notExistsCall = await query(service, workspace, 'src/Domain/ThinkUse.php', await at(workspace, 'src/Domain/ThinkUse.php', '->whereNotExists', 1, 4))
  assert.equal(describe(notExistsCall.definition[0]), `ThinkQuery.php:${notExistsLine}`)
})

test('定义：Laravel 风格魔术转发与 Yii 风格 find() 链', async (t) => {
  const { service, workspace } = await setup(t)
  await mkdir(join(workspace, 'src/Framework'), { recursive: true })
  await writeFile(join(workspace, 'src/Framework/LaravelFramework.php'), `<?php
namespace App\\Framework;

class LaravelQuery
{
    /** @return $this */
    public function where($column, $value = null)
    {
        return $this;
    }

    /** @return $this */
    public function whereExists($callback)
    {
        return $this;
    }
}

class LaravelEloquentBuilder
{
    /** @var LaravelQuery */
    protected $query;

    public function __call($method, $parameters)
    {
        return $this->forwardCallTo($this->query, $method, $parameters);
    }

    protected function forwardCallTo($object, $method, $parameters)
    {
        return $object->{$method}(...$parameters);
    }
}

class LaravelModel
{
    public function __call($method, $parameters)
    {
        return $this->forwardCallTo($this->newQuery(), $method, $parameters);
    }

    public static function __callStatic($method, $parameters)
    {
        return (new static)->$method(...$parameters);
    }

    protected function forwardCallTo($object, $method, $parameters)
    {
        return $object->{$method}(...$parameters);
    }

    public function newQuery(): LaravelEloquentBuilder
    {
        return new LaravelEloquentBuilder();
    }
}

class LaravelCustomer extends LaravelModel
{
}
`)
  await writeFile(join(workspace, 'src/Framework/YiiFramework.php'), `<?php
namespace App\\Framework;

/**
 * @method static YiiQuery whereDynamic(string $column)
 */
class YiiActiveRecord
{
    /** @return YiiQuery */
    public static function find()
    {
        return new YiiQuery();
    }
}

class YiiQuery
{
    /** @return $this */
    public function where($condition)
    {
        return $this;
    }
}

class YiiCustomer extends YiiActiveRecord
{
}
`)
  await writeFile(join(workspace, 'src/Domain/FrameworkUse.php'), `<?php
namespace App\\Domain;

use App\\Framework\\LaravelCustomer;
use App\\Framework\\YiiCustomer;

final class FrameworkUse
{
    public function run(): void
    {
        LaravelCustomer::where('id', 1)->whereExists(function ($query): void {});
        YiiCustomer::find()->where(['id' => 1]);
        YiiCustomer::whereDynamic('name');
    }
}
`)
  await service.refreshNow()

  const laravelWhereLine = (await at(workspace, 'src/Framework/LaravelFramework.php', 'function where(', 1, 0)).line + 1
  const laravelExistsLine = (await at(workspace, 'src/Framework/LaravelFramework.php', 'function whereExists', 1, 0)).line + 1
  const yiiWhereLine = (await at(workspace, 'src/Framework/YiiFramework.php', 'function where(', 1, 0)).line + 1
  const yiiClassLine = (await at(workspace, 'src/Framework/YiiFramework.php', 'class YiiActiveRecord', 1, 0)).line + 1

  const laravelWhere = await query(service, workspace, 'src/Domain/FrameworkUse.php', await at(workspace, 'src/Domain/FrameworkUse.php', 'LaravelCustomer::where', 1, 18))
  assert.equal(describe(laravelWhere.definition[0]), `LaravelFramework.php:${laravelWhereLine}`)
  const laravelExists = await query(service, workspace, 'src/Domain/FrameworkUse.php', await at(workspace, 'src/Domain/FrameworkUse.php', '->whereExists', 1, 4))
  assert.equal(describe(laravelExists.definition[0]), `LaravelFramework.php:${laravelExistsLine}`)

  const yiiFind = await query(service, workspace, 'src/Domain/FrameworkUse.php', await at(workspace, 'src/Domain/FrameworkUse.php', 'YiiCustomer::find', 1, 14))
  assert.equal(describe(yiiFind.definition[0]), `YiiFramework.php:${(await at(workspace, 'src/Framework/YiiFramework.php', 'function find', 1, 0)).line + 1}`)
  const yiiWhere = await query(service, workspace, 'src/Domain/FrameworkUse.php', await at(workspace, 'src/Domain/FrameworkUse.php', '->where(', 1, 4))
  assert.equal(describe(yiiWhere.definition[0]), `YiiFramework.php:${yiiWhereLine}`)
  const yiiDoc = await query(service, workspace, 'src/Domain/FrameworkUse.php', await at(workspace, 'src/Domain/FrameworkUse.php', 'YiiCustomer::whereDynamic', 1, 15))
  assert.equal(describe(yiiDoc.definition[0]), `YiiFramework.php:${yiiClassLine}`)
  assert.match(yiiDoc.hover.contents.value, /static function whereDynamic\(string \$column\): YiiQuery/)
})

test('引用：类/方法/属性/常量/函数，含 use 别名', async (t) => {
  const { service, workspace } = await setup(t)
  await writeFile(join(workspace, 'src/Domain/OrderAlias.php'), `<?php
namespace App\\Domain;

use App\\Domain\\Order as OrderAlias;

final class OrderAliasUser
{
    public function run(OrderAlias $order, OrderAlias $other): string
    {
        return $order->number() . $other->number();
    }
}
`)
  await service.refreshNow()
  assert.equal(service.index.maps.fileByPath.has('src/Domain/OrderAlias.php'), true)

  const typeRefs = await query(service, workspace, 'src/Domain/Order.php', await at(workspace, 'src/Domain/Order.php', 'final class Order', 1, 12))
  const typeLocations = new Set(typeRefs.references.map(describe))
  const aliasImportLine = (await at(workspace, 'src/Domain/OrderAlias.php', 'use App\\Domain\\Order as OrderAlias;', 1, 0)).line + 1
  const aliasParamLine = (await at(workspace, 'src/Domain/OrderAlias.php', 'OrderAlias $order', 1, 0)).line + 1
  const controllerImportLine = (await at(workspace, 'src/Controller/OrderController.php', 'use App\\Domain\\Order;', 1, 0)).line + 1
  assert.equal(typeLocations.has(`OrderAlias.php:${aliasImportLine}`), true)
  assert.equal(typeLocations.has(`OrderAlias.php:${aliasParamLine}`), true)
  assert.equal(typeLocations.has(`OrderController.php:${controllerImportLine}`), true)

  const methodRefs = await query(service, workspace, 'src/Domain/Order.php', await at(workspace, 'src/Domain/Order.php', 'public function number', 1, 17))
  const methodLocations = new Set(methodRefs.references.map(describe))
  assert.equal(methodLocations.has(`OrderAlias.php:${aliasParamLine + 2}`), true)

  const constantRefs = await query(service, workspace, 'src/Domain/OrderStatus.php', await at(workspace, 'src/Domain/OrderStatus.php', 'case Pending', 1, 5))
  assert.equal(constantRefs.references.length >= 6, true)

  const globalFunction = await query(service, workspace, 'src/Support/helpers.php', await at(workspace, 'src/Support/helpers.php', 'function money', 1, 9))
  assert.equal(globalFunction.references.length >= 2, true)
})

test('实现：接口 → 实现类；实现方法 → 子类覆盖', async (t) => {
  const { service, workspace } = await setup(t)
  const iface = await query(service, workspace, 'src/Repository/OrderRepositoryInterface.php', await at(workspace, 'src/Repository/OrderRepositoryInterface.php', 'function all', 1, 9))
  assert.equal(iface.implementation.length, 1)
  assert.equal(describe(iface.implementation[0]), 'InMemoryOrderRepository.php:46')

  const call = await query(service, workspace, 'src/Service/OrderService.php', await at(workspace, 'src/Service/OrderService.php', '$this->repository->all()', 1, 19))
  assert.equal(call.implementation.length, 1)
  assert.equal(describe(call.implementation[0]), 'InMemoryOrderRepository.php:46')
})

test('悬停：类型/方法/属性/本地变量 + 文件位置', async (t) => {
  const { service, workspace } = await setup(t)
  const type = await query(service, workspace, 'src/Domain/Order.php', await at(workspace, 'src/Domain/Order.php', 'final class Order', 1, 12))
  assert.match(type.hover.contents.value, /final class Order/)
  assert.match(type.hover.contents.value, /App\\Domain\\Order/)
  assert.match(type.hover.contents.value, /Order\.php:\d+/)

  const variable = await query(service, workspace, 'src/Service/OrderService.php', await at(workspace, 'src/Service/OrderService.php', '$order = $this->find', 1, 1))
  if (variable.hover !== null) assert.match(variable.hover.contents.value, /\$order: Order/)
})

test('增量刷新：新增文件后索引与查询一起更新', async (t) => {
  const { service, workspace } = await setup(t)
  const file = join(workspace, 'src/Service/NewHelper.php')
  await writeFile(file, `<?php
namespace App\\Service;

final class NewHelper
{
    public function ping(): string
    {
        return 'pong';
    }
}
`)
  await service.refreshNow()
  assert.equal(service.index.maps.fileByPath.has('src/Service/NewHelper.php'), true)
  const hover = await query(service, workspace, 'src/Service/NewHelper.php', await at(workspace, 'src/Service/NewHelper.php', 'function ping', 1, 9))
  assert.match(hover.hover.contents.value, /function ping\(\): string/)
})

test('暖启动：复用缓存，不重新解析', async (t) => {
  const { workspace, indexRoot, service, config } = await setup(t)
  void workspace
  service.dispose()

  const rootUri = pathToFileURL(workspace).href
  const again = createService({
    rootPath: workspace,
    rootUri,
    indexDir: indexDirFor(config, workspace, rootUri),
    config: normalizeOptions({ indexDir: indexRoot }),
    documents: undefined,
  })
  const started = performance.now()
  await again.warmUp()
  const elapsed = performance.now() - started
  assert.equal(again.index.stats.cached, true)
  assert.equal(elapsed < 1000, true, `warm start took ${elapsed}ms`)
  // 吸收 warmUp 触发的后台刷新，再释放。
  await again.refreshNow()
  again.dispose()
})

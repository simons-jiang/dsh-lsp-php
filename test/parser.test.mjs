import test from 'node:test'
import assert from 'node:assert/strict'
import { ensureParser, extractFile, parseSource, cleanDocblock } from '../src/index/parse.mjs'

const SAMPLE = `<?php

declare(strict_types=1);

namespace App\\Domain;

use Acme\\Money\\Money;
use App\\Support\\{Helper, Str as Text};
use function App\\Support\\helper;
use const App\\Support\\VERSION;

/** 订单聚合根。 */
#[Entity]
final class Order extends BaseOrder implements HasItems, \\JsonSerializable
{
    use Timestamps, Loggable;

    public const string STATUS = 'new';
    /** 名称。 */
    private ?Money $money = null;
    public int $count = 0, $other = 0;

    public function __construct(private readonly Money $price)
    {
    }

    /**
     * 查找订单。
     *
     * @param int $id 订单号
     * @return Order|null
     */
    public function find(int $id, ?Money $money = null): ?self
    {
        return null;
    }
}

interface HasItems
{
    public function items(): array;
}

trait Loggable
{
    public function log(string $message): void
    {
    }
}

enum Status: string implements HasLabel
{
    case New = 'new';
    case Done = 'done';

    public const DEFAULT = self::New;

    public function label(): string
    {
        return $this->value;
    }
}

function top_level(int $a): int
{
    return $a;
}

const GLOBAL_LIMIT = 10;
define('DEFINED_FLAG', true);
`

test('extractFile：命名空间、use（别名/分组/函数/常量）', async () => {
  await ensureParser()
  const record = await extractFile(SAMPLE, 'src/Order.php')
  assert.equal(record.namespace, 'App\\Domain')
  assert.deepEqual(record.uses.classes, [
    { fqn: 'Acme\\Money\\Money', alias: 'Money' },
    { fqn: 'App\\Support\\Helper', alias: 'Helper' },
    { fqn: 'App\\Support\\Str', alias: 'Text' },
  ])
  assert.deepEqual(record.uses.functions, [{ fqn: 'App\\Support\\helper', alias: 'helper' }])
  assert.deepEqual(record.uses.consts, [{ fqn: 'App\\Support\\VERSION', alias: 'VERSION' }])
  assert.equal(record.hasError, false)
})

test('extractFile：类、继承、接口、Trait、成员与 docblock', async () => {
  const record = await extractFile(SAMPLE, 'src/Order.php')
  const order = record.classes.find((type) => type.name === 'Order')
  assert.ok(order)
  assert.equal(order.kind, 'class')
  assert.equal(order.fqn, 'App\\Domain\\Order')
  assert.equal(order.doc, '订单聚合根。')
  assert.deepEqual(order.extends, ['App\\Domain\\BaseOrder'])
  assert.deepEqual(order.implements, ['App\\Domain\\HasItems', 'JsonSerializable'])
  assert.deepEqual(order.traits, ['App\\Domain\\Timestamps', 'App\\Domain\\Loggable'])
  assert.equal(order.members.filter((member) => member.kind === 'method').length, 2)
  const find = order.members.find((member) => member.name === 'find')
  assert.equal(find.returnType, '?self')
  assert.equal(find.params[0].type, 'int')
  assert.equal(find.doc.includes('查找订单'), true)
  assert.equal(find.docTypes.params.id, 'int')
  assert.equal(find.docTypes.return, 'Order|null')
  // 构造器提升参数同时成为一个属性成员。
  const promoted = order.members.find((member) => member.kind === 'property' && member.promoted === true)
  assert.equal(promoted.name, 'price')
  assert.equal(promoted.type, 'Money')
  // 多个属性共享声明节点，但名字与范围各自独立。
  const properties = order.members.filter((member) => member.kind === 'property' && member.promoted !== true)
  assert.deepEqual(properties.map((member) => member.name), ['money', 'count', 'other'])
  const constant = order.members.find((member) => member.kind === 'const')
  assert.equal(constant.name, 'STATUS')
  assert.equal(constant.type, 'string')
})

test('extractFile：类 docblock 的 @mixin / @method / @property 标签', async () => {
  await ensureParser()
  const record = await extractFile(`<?php
namespace App\\Models;

use Vendor\\Query;

/**
 * @mixin Query
 * @method static Query whereDynamic(string $column, mixed $value = null)
 * @method ($value is true ? Query : static) asArray($value = true) Sets array mode
 * @property-read Query $builder
 * @property string|null $label
 */
class Model {}
`, 'src/Model.php')
  const model = record.classes.find((type) => type.name === 'Model')
  assert.ok(model)
  assert.deepEqual(model.mixins, ['Query'])
  assert.deepEqual(model.docMethods.map((member) => member.name), ['whereDynamic', 'asArray'])
  assert.equal(model.docMethods[0].modifiers[0], 'static')
  assert.equal(model.docMethods[0].docTypes.return, 'Query')
  assert.equal(model.docMethods[0].params[0].name, 'column')
  assert.equal(model.docMethods[0].params[0].type, 'string')
  assert.equal(model.docMethods[1].docTypes.return, '($value is true ? Query : static)')
  assert.equal(model.docMethods[1].doc, 'Sets array mode')
  assert.deepEqual(
    model.docProperties.map((member) => [member.name, member.type]),
    [['builder', 'Query'], ['label', 'string|null']],
  )
})

test('extractFile：__call / __callStatic 的静态可确定转发', async () => {
  await ensureParser()
  const record = await extractFile(`<?php
namespace App;

class ThinkModel
{
    public static function __callStatic($method, $args)
    {
        $model = new static();
        $db = $model->db();
        return call_user_func_array([$db, $method], $args);
    }

    public function __call($method, $args)
    {
        return $this->forwardCallTo($this->newQuery(), $method, $args);
    }
}

class DirectForwarder
{
    public function __call($method, $args)
    {
        return $this->query->$method(...$args);
    }
}
`, 'src/Model.php')
  const model = record.classes.find((type) => type.name === 'ThinkModel')
  const magicStatic = model.members.find((member) => member.name === '__callStatic')
  assert.deepEqual(magicStatic.forward, {
    target: { kind: 'method', receiver: { kind: 'this' }, name: 'db' },
  })
  const magic = model.members.find((member) => member.name === '__call')
  assert.deepEqual(magic.forward, {
    target: { kind: 'method', receiver: { kind: 'this' }, name: 'newQuery' },
  })
  const direct = record.classes.find((type) => type.name === 'DirectForwarder')
  const directMagic = direct.members.find((member) => member.name === '__call')
  assert.deepEqual(directMagic.forward, {
    target: { kind: 'property', receiver: { kind: 'this' }, name: 'query' },
  })
})

test('extractFile：接口、Trait、枚举（含枚举常量与方法）', async () => {
  const record = await extractFile(SAMPLE, 'src/Order.php')
  const hasItems = record.classes.find((type) => type.name === 'HasItems')
  assert.equal(hasItems.kind, 'interface')
  assert.equal(hasItems.members[0].abstract, true)
  const loggable = record.classes.find((type) => type.name === 'Loggable')
  assert.equal(loggable.kind, 'trait')
  const status = record.classes.find((type) => type.name === 'Status')
  assert.equal(status.kind, 'enum')
  assert.equal(status.enumBackingType, 'string')
  assert.deepEqual(status.members.map((member) => member.name).filter(Boolean).sort(), ['DEFAULT', 'Done', 'New', 'label'])
  const cases = status.members.filter((member) => member.kind === 'enumCase')
  assert.deepEqual(cases.map((member) => member.valueText), ["'new'", "'done'"])
})

test('extractFile：顶层函数、const 与 define', async () => {
  const record = await extractFile(SAMPLE, 'src/Order.php')
  const fn = record.functions.find((entry) => entry.name === 'top_level')
  assert.equal(fn.fqn, 'App\\Domain\\top_level')
  assert.equal(fn.returnType, 'int')
  const names = record.consts.map((entry) => entry.name).sort()
  assert.deepEqual(names, ['DEFINED_FLAG', 'GLOBAL_LIMIT'])
  const limit = record.consts.find((entry) => entry.name === 'GLOBAL_LIMIT')
  assert.equal(limit.fqn, 'App\\Domain\\GLOBAL_LIMIT')
})

test('extractFile：标识符集合与外部类型候选', async () => {
  const record = await extractFile(SAMPLE, 'src/Order.php')
  for (const name of ['order', 'find', 'money', 'hasitems', 'status', 'price']) {
    assert.equal(record.names.includes(name), true, `missing ${name}`)
  }
  assert.equal(record.classes[0].implements.includes('JsonSerializable'), true)
  assert.equal(record.typeRefs.some((ref) => ref.toLowerCase() === 'entity'), true)
})

test('docblock：尾随注释不算文档注释', async () => {
  const source = `<?php
class Doc
{
    public string $x = 'x'; // 尾随注释
    /** 真正的文档。 */
    public string $y = 'y';
}`
  const record = await extractFile(source, 'src/Doc.php')
  const doc = record.classes[0]
  const x = doc.members.find((member) => member.name === 'x')
  const y = doc.members.find((member) => member.name === 'y')
  assert.equal(x.doc, '')
  assert.equal(y.doc, '真正的文档。')
  assert.equal(cleanDocblock('/**\n * 第一行\n * 第二行\n */'), '第一行\n第二行')
})

test('位置单位：UTF-16 code unit（与 LSP 一致）', async () => {
  const source = `<?php\n$中文 = '😀x';\n$emoji = "👍🏽 ok";`
  const tree = await parseSource(source)
  try {
    const content = tree.rootNode.descendantsOfType('string_content')
    assert.equal(content[0].startPosition.column, 7)
    assert.equal(content[0].endPosition.column, 10)
    assert.equal(content[1].startPosition.column, 10)
    assert.equal(content[1].endPosition.column, 17)
  } finally {
    tree.delete()
  }
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { flatSymbolsOfSource, prepareSymbols, symbolsOfSource } from '../src/symbols.mjs'

await prepareSymbols()

/** 与宿主同一条判定：包含该行、范围最小的符号。 */
function enclosing(flat, line) {
  let best
  for (const symbol of flat) {
    if (line < symbol.startLine || line > symbol.endLine) continue
    if (best === undefined || symbol.endLine - symbol.startLine < best.endLine - best.startLine) best = symbol
  }
  return best
}

const CONTROLLER = `<?php

namespace App\\Web;

use App\\Service\\OrderService;

class OrderController
{
    private string $service = OrderService::class;

    public const PAGE_SIZE = 20;

    /**
     * 分页查询。
     */
    public function selectPage(
        Query $query,
        int $page = 1
    ): Response {
        return $this->service->selectPage($query);
    }
}

function helper(int $x): int
{
    return $x + 1;
}
`

test('类、属性、常量、方法都进大纲', () => {
  const symbols = symbolsOfSource(CONTROLLER)
  assert.equal(symbols.length, 2)
  const type = symbols[0]
  assert.equal(type.name, 'OrderController')
  assert.equal(type.kind, 'class')

  const names = type.children.map((symbol) => `${symbol.kind}:${symbol.name}`)
  assert.deepEqual(names, ['field:service', 'constant:PAGE_SIZE', 'method:selectPage'])

  const method = type.children[2]
  assert.equal(method.detail, 'selectPage(Query, int)')
  assert.equal(method.selectionRange.start.line, 15)
})

test('跨行方法签名里的调用归属到该方法', () => {
  const flat = flatSymbolsOfSource(CONTROLLER)
  const symbol = enclosing(flat, 19)
  assert.equal(symbol?.name, 'selectPage')
  assert.equal(symbol?.kind, 'method')
})

test('属性初始化器里的调用归属到属性', () => {
  const flat = flatSymbolsOfSource(CONTROLLER)
  const symbol = enclosing(flat, 8)
  assert.equal(symbol?.name, 'service')
  assert.equal(symbol?.kind, 'field')
})

test('顶层函数是一个独立符号', () => {
  const flat = flatSymbolsOfSource(CONTROLLER)
  const fn = flat.find((symbol) => symbol.name === 'helper')
  assert.ok(fn !== undefined)
  assert.equal(fn.kind, 'function')
  assert.equal(fn.detail, 'helper(int)')
})

test('接口、trait、枚举与枚举 case', () => {
  const text = `<?php
interface Contract { public function run(): void; }

trait Loggable { public function log(): void {} }

enum Status: string {
    case Open = 'open';
    public function label(): string { return $this->value; }
}
`
  const flat = flatSymbolsOfSource(text)
  const byName = new Map(flat.map((symbol) => [symbol.name, symbol]))
  assert.equal(byName.get('Contract')?.kind, 'interface')
  assert.equal(byName.get('Loggable')?.kind, 'trait')
  assert.equal(byName.get('Status')?.kind, 'enum')
  assert.equal(byName.get('Open')?.kind, 'enumConstant')
  assert.equal(byName.get('run')?.kind, 'method')
  assert.equal(byName.get('label')?.kind, 'method')
  assert.equal(enclosing(flat, 7)?.name, 'label')
})

test('闭包不会被当成顶层函数', () => {
  const text = `<?php
$fn = function (int $x): int { return $x; };
`
  const flat = flatSymbolsOfSource(text)
  assert.equal(flat.filter((symbol) => symbol.kind === 'function').length, 0)
})

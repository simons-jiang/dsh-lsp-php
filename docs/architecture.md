# 架构

![dsh-lsp-php 架构](diagrams/architecture.svg)

矢量源 [architecture.svg](diagrams/architecture.svg)｜2x 位图 [architecture.png](diagrams/architecture.png)。
蓝 = DSH 宿主，绿 = 服务器子进程，紫 = 服务器读写的三类外部数据；编号与
[README 的一次查询流程](../README.md#一次查询的数据流) 对应。

目标只有一句话：**用最小代价回答「这是谁、谁在用、谁实现、长什么样」四个问题**。
因此没有类型检查器、没有编译、没有后台常驻进程：一个 workspace 一个 stdio 服务器，
一棵 tree-sitter 语法树，一个 gzip 索引。

## 1. 分层

```
┌────────────────────────────────────────────────────────────┐
│ DSH ctx.lsp  ←  dsh-lsp-stdio（读文件、临时 didOpen、串行查询） │
└──────────────────────────────┬─────────────────────────────┘
                               │ stdio JSON-RPC
┌──────────────────────────────▼─────────────────────────────┐
│ src/main.mjs    能力声明 / 生命周期 / 四个 handler            │
│ src/service.mjs 索引生命周期 · 增量刷新 · 查询编排             │
├────────────────────────────────────────────────────────────┤
│ src/index/        parse.mjs → 文件记录                       │
│                   build.mjs → 查询映射（FQN/名字/子类型）     │
│                   store.mjs → gzip 原子落盘                  │
├────────────────────────────────────────────────────────────┤
│ src/external/     composer.mjs → autoload 规则（不执行 PHP）  │
│                   build.mjs    → vendor 类型闭包             │
├────────────────────────────────────────────────────────────┤
│ src/resolve/      symbol.mjs  光标 → 符号                    │
│                   types.mjs   名字 → 类型（use/命名空间）     │
│                   members.mjs 类型层级 → 成员                 │
│                   scope.mjs   变量/表达式类型推断             │
│                   resolve.mjs 定义 / 引用 / 实现              │
│                   hover.mjs   悬停渲染                        │
└────────────────────────────────────────────────────────────┘
```

## 2. 索引记录

每个 PHP 文件一条记录（相对路径 → record）：

```js
{
  path: 'src/Service/OrderService.php',
  namespace: 'App\\Service',
  uses: { classes: [{ fqn, alias }], functions: [...], consts: [...] },
  classes: [{
    kind: 'class' | 'interface' | 'trait' | 'enum',
    name, fqn,
    range, nameRange,                 // 声明范围 / 名字范围（UTF-16）
    doc, modifiers,
    extends: [fqn], implements: [fqn], traits: [fqn],
    mixins: ['Query'],                // 类 docblock 的 @mixin（原文，按文件 use 解析）
    docMethods: [{ name, params, docTypes, modifiers, virtual: true }],   // @method
    docProperties: [{ name, type, docTypes, virtual: true }],             // @property*
    enumBackingType: 'string',
    members: [{
      kind: 'method' | 'property' | 'const' | 'enumCase',
      name, nameRange, range,
      doc, modifiers, type, returnType, valueText,
      params: [{ name, type, docType, variadic, byRef, promoted }],
      docTypes: { params: {}, return: '', var: '' },
      forward: { target: descriptor }   // 仅 __call / __callStatic 的静态可确定转发
    }]
  }],
  functions: [{ name, fqn, nameRange, params, returnType, docTypes, doc }],
  consts: [{ name, fqn, nameRange }],
  names: ['order', 'find', ...],      // 小写、去重、排序：引用查询的候选过滤
  typeRefs: ['Money', '\\Acme\\Money\\Money']  // 只用于外部闭包，可有前导 \
}
```

刻意**不存**的东西：语法树、源码、每个标识符的位置、docblock 全文（截断 1200 字符）。
`names` 是唯一随文件大小线性增长的部分，所以用小写 + 去重 + 排序压到最小。

`forward.target` 是表达式描述符（`this` / `type` / `property` / `method` / `staticMethod`），
不含源码；索引格式版本随这些字段升到 `2`，旧缓存会被丢弃重建。

位置直接用 tree-sitter 的 `startPosition` / `endPosition`。这个 grammar 的列单位是
UTF-16 code unit，和 LSP 的 `character` 完全一致，中文与 emoji 不需要换算（`test/parser.test.mjs` 有断言）。

## 3. 解析（`index/parse.mjs`）

- 用 `web-tree-sitter@0.25.0` 加载 `vendor/tree-sitter-php.wasm`（tree-sitter-php 0.24.2，
  支持 PHP 8.4：enum 常量、property hooks、readonly class、Attribute）；
- 声明抽取用 `descendantsOfType` 而不是只看顶层，解析出错（tree-sitter 会自愈）时仍能
  拿到已经成形的类/方法；
- docblock 只认「上一行、独立成行、`/**` 开头」的注释：尾随注释（`public $x; // ...`）
  不算，`#[Attr]` 是声明自己的子节点所以不挡路；
- 成员修饰符、参数类型、返回类型、构造器提升属性、enum case 都在这一层落成普通对象；
- `names` 收集所有 `name` / `variable_name`（去 `$`）；`typeRefs` 收集
  `new X`、`X::`、`instanceof`、Attribute、catch、类型标注等「可能是类名」的原文，
  保留前导 `\`（它决定绝对名还是命名空间相对名）。

## 4. 建索引与刷新（`index/build.mjs`、`service.mjs`）

- **冷启动**：`listPhpFiles`（跳过默认目录 + 点目录 + 符号链接）→ 并发读盘/解析 →
  外部闭包 → 落盘；
- **暖启动**：`loadIndex` 命中 `manifest.version` + `rootUri` 后立即就绪，再在后台
  按 mtime/size 核对：没变的文件复用记录，变了/新增的解析，消失的丢弃；
- **查询前刷新**：每次语义查询前 await mtime/size 核对；没有变化只做 stat 扫描，有变化才重建映射并落盘；
- **落盘**：`gzip(JSON)` + 临时文件 + rename，查询映射里的 `record` 反向引用在序列化时剔除。

`buildMaps` 一次遍历产出：

| map | 用途 |
|---|---|
| `typesByFqn` / `typesByLowerName` | 跨文件找类型（PHP 类名大小写不敏感） |
| `subtypesByFqn` | 实现/子类查询 |
| `filesByName` | 引用查询的候选文件过滤 |
| `filesByUseFqn` | 有 `use` 别名时也要进候选文件 |
| `functionsByFqn` / `constsByFqn` | 函数/常量解析 |
| `methodsByLowerName` | 接收者类型未知时的「唯一同名方法」兜底 |

## 5. 外部（vendor）闭包（`external/`）

工作区索引刻意不收 `vendor/`。要导航框架类时：

1. 从工作区的 `use` 导入、extends/implements/traits、类型标注、`new`/`X::` 等收集类名；
2. 读 `composer.json` + `vendor/composer/autoload_*.php`（classmap / PSR-4 / PSR-0 /
   files），这些文件是 `return array(...)` 字面量，用一个只认 `__DIR__`、`dirname()`、
   字符串拼接与两个局部变量的求值器解析——**不执行 PHP**；
3. FQN → classmap 精确命中，否则最长 PSR-4 前缀拼路径；
4. 只解析命中的单个文件，注册其类/函数/常量，再沿父类/接口/Trait 与成员类型继续
   BFS；受 `externalLimit` 与 20 秒预算约束；
5. `autoload_files.php` 里的函数文件（Laravel `helpers.php` 这类）整文件解析。

结果随索引一起落盘，暖启动不扫 vendor。Composer 依赖更新后由增量刷新重建。

## 6. 解析算法（`resolve/`）

### 6.1 光标 → 符号（`symbol.mjs`）

只认名字节点；`qualified_name` 归一到最外层（点 `App\Models\Order` 的任意一段都按
完整类名解析）；`variable_name` 取 `$` 后的名字。符号种类：

`classDeclaration`、`methodDeclaration`、`functionDeclaration`、`propertyDeclaration`、
`constantDeclaration`、`enumCaseDeclaration`、`parameterDeclaration`、`import`、
`methodCall`、`propertyAccess`、`constantAccess`、`functionCall`、`constructorCall`、
`typeReference`、`constantReference`、`variable`。

### 6.2 类型名展开（`types.mjs`）

按 PHP 运行时规则：

1. `self` / `static` → 当前类；`parent` → 父类；
2. 前导 `\` → 绝对 FQN；
3. `use` 别名（大小写不敏感）替换首段；
4. 无前导 `\` 的限定名 → 当前命名空间 + 名字；
5. 只在完全找不到时做一次「全局同名类型」兜底（内建类常见写法）。

内部推断出来的 FQN 会带前导 `\` 再参与解析，避免被当成命名空间相对名展开两次。

### 6.3 接收者类型推断（`scope.mjs`）

保守但够用：

- `$this` → 当前类；
- 赋值右侧：`new X`、`clone`、属性、方法返回值、函数返回值、字面量、`Foo::make()`；
- 参数/属性/构造器提升：原生类型优先，`array`/`iterable` 时改用 docblock 的
  `Order[]` / `array<int, Order>` / `Collection<int, Order>`；
- `foreach` 值：集合表达式的元素类型；
- 模板文件里的 `/** @var Order $order */`；
- 链式：`$this->repo->find()->detail()` 逐层推断，深度上限 8。

推断不出来时返回 `undefined`，上层绝不按同名瞎猜。

### 6.4 成员查找（`members.mjs`）

按 PHP 语义：自己 → trait → 父类 → 接口。方法名大小写不敏感；属性名与常量名大小写
敏感。接口方法在子类里的同名声明即覆盖（用于「实现」与引用合并）。

真实声明找不到时按 `@mixin` 类型、类上的 `@method` / `@property*` 补充。调用查询再对
`__call` / `__callStatic` 做递归解析：解析 `$target->$method()`、
`call_user_func_array([$target, $method], ...)`、`forwardCallTo($target, $method, ...)` 的
目标表达式类型，沿属性/方法返回类型继续查找，并用 visited 集合防止环。目标类型只在
静态可确定时使用；运行时动态拼接、条件分支里的转发返回「未找到」，不猜同名方法。

### 6.5 引用（`resolve.mjs`）

1. 先算声明目标，把声明本身放进结果（`includeDeclaration` 恒真）；
2. 用 `filesByName` / `filesByUseFqn` 缩小候选文件；
3. 对候选文件逐棵语法树扫调用/引用节点，逐个解析目标后与声明比较；
4. 方法按 override 契约合并：实现类里的调用算接口方法的引用；
5. 5 秒预算 + 2000 条上限，超时返回已有结果。

别名预过滤：文件 `use App\Order as O;` 时只扫文本等于 `O`（或完整 `App\Order`）的节点，
避免每个文件都解析所有名字。

## 7. 缓存与内存

- `ContextStore` 缓存最近 64 个文件的语法树，淘汰时显式 `tree.delete()`；
- 引用查询会连续解析几百个文件，查询文件本身可能被淘汰；读树前检查
  `tree.rootNode`，被淘汰就重新读盘（`test` 里踩过这个坑）；
- 索引对象整体替换（不原地改），查询拿到的是一致快照。

## 8. 失败策略

- 解析错误：tree-sitter 自愈，能抽多少声明抽多少；
- 文件读失败/超限：跳过并写 stderr 警告，不影响其他文件；
- 索引落盘失败：本次会话继续用内存索引；
- 查询不到：返回 `null`（LSP 约定），不返回假位置。

所有日志只写 stderr：LSP 的 stdout 是 JSON-RPC 帧，任何多余输出都会破坏协议。
DSH 会保留 stderr 尾部用于诊断。

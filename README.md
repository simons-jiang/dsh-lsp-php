# dsh-lsp-php

面向 AI 环境的**只读 PHP 语言服务器**：实现 DSH `ctx.lsp` 需要的四个语义操作——
定义、引用、实现、悬停——外加一个文件大纲（`textDocument/documentSymbol`），
用 tree-sitter 建索引，索引全部放在工作区之外。

它不是 IntelliJ / PhpStorm 的替代品，也不做编译：没有补全、诊断、重命名、格式化、
code action、语义高亮。目标是把「AI 和代码工作区真正需要的语义导航」做小、做快、做便宜。

- 纯 Node 实现，**不需要安装 PHP，也不需要 `composer install`**；
- 索引默认跳过 `vendor/`，按 Composer 的 autoload 规则**按需**解析框架类；
- 索引落盘在 `~/.dsh/lsp-data/dsh-lsp-php/<workspace-id>/`，**绝不往项目里写文件**；
- 冷索引 3000 个 PHP 文件约 0.8 秒，暖启动约 40ms，索引 gzip 约 190KB。

## 为什么

`dsh-ide-window` 的语义导航只消费 DSH LSP seam 的四个操作。JetBrains 的 PHP 支持虽然
完整，但安装包以 GB 计、需要 IDE 授权、首次索引要几十秒；phpactor / intelephense 之类
又要 PHP 运行时或额外配置。而代码工作区里真正每天用的，是「双击跳到定义」「看谁调用了
它」「接口有哪些实现」这几件事。

本项目把这件事做到最小：

| | dsh-lsp-php |
|---|---|
| 安装 | 一个 npm 包，解包约 1.2 MB（其中语法 wasm 1.0 MB），依赖 7.4 MB |
| 运行时 | Node ≥ 20（DSH 自带的 Node 即可） |
| 索引位置 | 工作区外（`~/.dsh/lsp-data/dsh-lsp-php/`） |
| 工作区写入 | 0 个文件 |
| 冷索引（3001 个文件 / 1.4 MB 源码） | 约 0.82 s |
| 暖启动（同一索引） | 约 43 ms |
| 索引体积（3001 个文件） | 189 KB gzip / 7.96 MB 原始 JSON |
| 定义 / 悬停 / 实现 | 0–2 ms |
| 引用 | 随候选文件数线性增长：示例项目 < 5 ms，3000 个文件同名方法最坏约 0.77 s |

数字来自 `node tools/bench.mjs --files 1000`（合成项目，见 [docs/evaluation.md](docs/evaluation.md)）。

## 支持的能力

四个 LSP 操作（`textDocument/definition`、`/references`、`/implementation`、`/hover`），
以及 DSH 做「临时打开」查询所需的 `textDocument/didOpen` / `didClose` 全量同步。

### 定义

- 类 / 接口 / Trait / 枚举名（含 `new`、`extends`、`implements`、Trait `use`、类型标注、
  `catch`、`instanceof`、Attribute、`Foo::class`）；
- 方法：`$this->m()`、`$obj->m()`、`Foo::m()`、`self::` / `static::` / `parent::`；
  接收者类型来自参数/属性/构造器提升/赋值右侧/链式方法返回值/docblock；
- 类 docblock 的 `@mixin`、`@method`、`@property` / `@property-read`，以及
  `__call` / `__callStatic` 里静态可确定的显式转发（`$target->$method()`、
  `call_user_func_array([$target, $method], ...)`、`forwardCallTo($target, $method, ...)`）。
  用于 ThinkPHP、Laravel、Yii 等框架把 `where` / `whereExists` 等查询方法转发到
  Query/Builder 的常见写法；依赖运行时拼装的方法名仍按 best effort 处理；
- 属性：`$this->p`、`$obj->p`、`Foo::$p`（含构造器提升属性、父类与 Trait 里的声明）；
- 类常量与枚举 case：`Foo::CONST`、`self::Case`、`OrderStatus::Pending`；
- 函数：同命名空间、`use function` 别名、全局回退；
- 全局常量：`const`、`define()`；
- `use` 导入（类 / 函数 / 常量，含分组与 `as` 别名）；
- 局部变量与参数：跳到最近的赋值/参数/foreach/catch 声明。

### 引用

按「声明目标」收集，恒包含声明本身：

- 类型：`use` 导入、类型标注、`new`、静态调用、Attribute、`instanceof`、`catch`；
  支持 `use App\Order as O;` 的别名引用；
- 方法：按接收者类型解析后匹配；接口方法会合并实现类的调用方（override 契约）；
- 属性、类常量、枚举 case、函数、全局常量；
- 局部变量只查当前文件，并按作用域区分同名变量。

### 实现

- 接口 → 实现类；抽象类/父类 → 具体子类；Trait → 使用它的类；
- 接口/父类方法 → 子类里的覆盖方法；
- 在调用点上查实现，会先解析出被调方法再列覆盖。

### 悬停

签名 + 全限定名 + 文件:行 + docblock 摘要：

```php
public function all(): array;
App\Repository\OrderRepositoryInterface::all
src/Repository/OrderRepositoryInterface.php:19

@return Order[]
```

局部变量会显示推断出来的类型（`$order: Order`）；内建函数显示为
`PHP builtin function (no source to navigate)`。

## 安装

```bash
npm install -g dsh-lsp-php
```

然后在 DSH profile 的 `cordis.patch.yml` 里把 PHP 接进 `lsp-stdio`。完整步骤（含已有
Java/TypeScript 配置时的合并写法、Windows 路径、验证与卸载）见
[docs/install.md](docs/install.md)。

最小配置长这样：

```yaml
- insert:
    - id: lsp
      name: "@deepseek-ai/dsh-lsp"
    - id: lsp-stdio
      name: "@deepseek-ai/dsh-lsp-stdio"
      config:
        servers:
          php:
            command: /absolute/path/to/node
            args:
              - /absolute/path/to/node_modules/dsh-lsp-php/bin/dsh-lsp-php.mjs
              - --stdio
            extensionToLanguage:
              ".php": php
              ".phtml": php
            initializationOptions:
              indexDir: /Users/you/.dsh/lsp-data/dsh-lsp-php
            maxDocumentBytes: 4000000
```

改完完全退出 DSH 再启动（语言服务器进程不会热替换），然后打开任意 `.php` 文件：

1. 双击 `$this->repository->all()` 的 `all()` → 跳到接口声明；
2. `⌘+单击` 接口方法 → 用法树里能看到实现类的调用方；
3. 在方法声明上悬停 → 签名、FQN、docblock；
4. 在接口方法上「实现」手势 → 列出实现类。

## 配置（`initializationOptions`）

| 键 | 默认值 | 说明 |
|---|---|---|
| `indexDir` | `${DSH_HOME:-~/.dsh}/lsp-data/dsh-lsp-php` | 索引根目录；必须是绝对路径。落在工作区内时回退到默认值 |
| `excludes` | 见下 | 额外跳过的目录名（与默认表合并） |
| `extensions` | `['.php', '.phtml']` | 参与索引的扩展名 |
| `maxFileBytes` | `2000000` | 单文件超过就跳过 |
| `maxResults` | `2000` | 引用结果上限 |
| `timeoutMs` | `5000` | 单次引用/实现查询的时间预算 |
| `composer` | `true` | 是否按 Composer autoload 解析 `vendor/` |
| `externalLimit` | `6000` | 外部类型闭包最多收多少个类 |
| `maxFiles` | `40000` | 单次索引最多收录多少个文件 |
| `concurrency` | `8` | 建索引时的并发读盘数 |

默认跳过的目录：`.git`、`.idea`、`.vscode`、`.history`、`node_modules`、`vendor`、
`storage`、`cache`、`runtime`、`tmp`、`temp`、`build`、`dist`、`out`、`coverage`、
`.phpunit.cache`、`.php-cs-fixer.cache`、`.phpstan.cache`、`.psalm`。

## 索引与边界

- **索引只存声明事实**：命名空间、use、类型/函数/常量及其成员签名、docblock 摘要、
  以及 `@mixin` / `@method` / `@property` 和魔术转发的轻量描述符；不存语法树、不存源码。
- **增量刷新**：每次语义查询前同步按 mtime/size 核对，未变化的文件直接复用；有变化
  才重建查询映射并落盘，查询不会读到旧分支的行号。
- **Composer 外部类型**：从工作区代码收集被引用的类名 → 用
  `vendor/composer/autoload_classmap.php` / `autoload_psr4.php` / `autoload_namespaces.php`
  定位单个文件 → 只解析命中的文件，并沿父类/接口/Trait 收闭包；
  `autoload_files.php` 里的函数文件（`helpers.php`）整文件解析，函数/常量可导航。
  这些 PHP 文件按字面量求值（`__DIR__`、`dirname()`、字符串拼接），**不执行 PHP**。
- **位置单位**：tree-sitter 给出的列就是 UTF-16 code unit，与 LSP 默认编码一致，
  中文与 emoji 不需要换算。

## 架构

![dsh-lsp-php 架构](docs/diagrams/architecture.svg)

矢量源文件 [architecture.svg](docs/diagrams/architecture.svg)｜2x 位图 [architecture.png](docs/diagrams/architecture.png)。
图中蓝色是 DSH 宿主、绿色是服务器子进程、紫色是它读写的外部数据；编号对应下面一次查询的完整链路。

### 一次查询的数据流

1. **`dsh-ide-window`**：双击 / `⌘+单击` / 悬停 → 宿主路由 `POST /dsh-ide/lsp`，带上工作区相对路径与 0 基 UTF-16 位置。
2. **`dsh-lsp`**：`ctx.lsp.query()` 按 `extensionToLanguage` 选 `php` provider。
3. **`dsh-lsp-stdio`**：从 `ctx.fs` 读整份源码，发 `didOpen`（languageId `php`）→ 请求 → `didClose`；同一工作区串行。
4. **`src/main.mjs`**：handler 先 `await ready`，再把位置交给 `src/service.mjs`；`ContextStore` 用 didOpen 文本解析当前文件（AST 缓存 LRU 64），文本与磁盘一致时直接复用。
5. **`src/resolve/`**：`symbolAt` 把光标变成符号 → `resolveTargets` 做类型展开（`use` 别名 / 当前命名空间）→ 接收者类型推断 → 成员/层级查找 → 得到声明目标。定义返回目标位置；引用用 `filesByName` / `filesByUseFqn` 选候选文件逐个解析匹配；实现走子类型闭包；悬停渲染签名。
6. **返回**：`Location[]` / `Hover` → provider 规范化 → 宿主转 1 基行号 → 浏览器；`didClose` 释放临时文档。索引和查询上下文都留在服务器进程内，不写项目。

### 启动与刷新

- **冷启动**：`initialize` 立即返回 → 后台 `listPhpFiles` → 逐个 `stat`/解析 → `buildMaps` → Composer 外部闭包 → `gzip` 落盘 → `ready`。
- **暖启动**：`loadIndex` 校验 `manifest.version` + `rootUri` → `gunzip + JSON.parse` → `buildMaps` → `ready`；随后后台按 mtime/size 核对，变化的文件重解析、消失的文件丢弃，结果原子替换并落盘。
- **增量**：每次语义查询前 await mtime/size 核对；没有变化只做 stat 扫描，不重建 maps、不写盘；有变化时解析变更并整体替换索引，并发查询共享同一次刷新。

### 代码结构

```
bin/dsh-lsp-php.mjs          可执行入口
src/main.mjs                 stdio LSP 握手、能力、文档同步、四个 handler
src/service.mjs              索引生命周期、增量刷新、查询编排
src/config.mjs               initializationOptions / 工作区 / 索引目录
src/index/parse.mjs          tree-sitter PHP 解析 → 文件记录
src/index/build.mjs          全量/增量建索引 + 查询映射
src/index/store.mjs          索引 gzip 原子落盘/加载
src/external/composer.mjs    Composer autoload 解析（不执行 PHP）
src/external/build.mjs       vendor 外部类型闭包
src/resolve/symbol.mjs       光标处符号识别
src/resolve/types.mjs        类型名展开、类型层级
src/resolve/members.mjs      方法/属性/常量/枚举 case 查找
src/resolve/scope.mjs        局部变量与表达式类型推断、@var 支持
src/resolve/resolve.mjs      定义 / 引用 / 实现
src/resolve/hover.mjs        悬停渲染
vendor/tree-sitter-php.wasm  PHP 语法（tree-sitter-php 0.24.2，含 PHP 8.4 支持）
examples/php-web/            端到端测试用的 PHP Web 项目
```

更细的算法与取舍见 [docs/architecture.md](docs/architecture.md)，
与 `dsh-ide-window` 的对接细节见 [docs/dsh-integration.md](docs/dsh-integration.md)。

## 测试

```bash
npm test          # 20+ 个用例：配置、解析、Composer、解析器、协议 e2e
node tools/bench.mjs --files 1000
```

`npm test` 里的协议测试会真实拉起 `bin/dsh-lsp-php.mjs --stdio`，对
`examples/php-web` 发 initialize / didOpen / definition / hover / references /
implementation / shutdown，并断言：

- 能力与位置编码符合 DSH seam 的要求；
- 索引文件只出现在传入的 `indexDir`；
- 整个工作区在测试前后**逐文件 sha256 不变**（索引不往项目里写东西）。

## 已知边界

- **动态特性不做猜测**：`$obj` 类型推断不出来时宁可返回空，也不跳到无关的同名方法；
  唯一例外是「工作区里恰好只有一个同名方法」时允许兜底。
- **内建函数/扩展类**（`strlen`、`PDO` 等）没有源码可跳，只给悬停提示。
- **Composer 外部闭包有上限**：`externalLimit` / 20 秒预算，超出部分不解析；
  没有 `-sources` 类似物，框架类只能读真实文件。
- **Trait 冲突处理里的别名**（`use T { T::m as n; }`）暂不作为独立方法声明索引。
- **同名方法大范围引用**：一个方法名出现在 3000 个文件里时，引用查询要逐个解析候选
  文件（约 0.77 s），仍受 5 s 预算与 2000 条结果上限约束。
- `.php` 在 `dsh-ide-window` 里已经能打开和导航；语法着色的关键字表与设置页的
  「语言服务」目录目前还没有 PHP 条目（`dsh-ide-window` 的后续小改动，不影响导航）。

## 许可

MIT。tree-sitter PHP 语法为 MIT，见 `vendor/tree-sitter-php.LICENSE`。

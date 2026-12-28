# Changelog

## Unreleased

- **类 docblock 与魔术转发的方法解析**：
  - 解析类上的 `@mixin`、`@method`、`@property` / `@property-read` / `@property-write`，
    成员查找把 mixin 真实成员、虚拟方法与虚拟属性纳入（索引格式版本升到 2）；
  - 识别 `__call` / `__callStatic` 的常见显式转发（`$target->$method()`、
    `call_user_func_array([$target, $method], ...)`、`forwardCallTo($target, $method, ...)`），
    沿成员类型/返回类型递归解析并防止循环；
  - ThinkPHP、Laravel、Yii 风格 fixture 覆盖静态查询入口、属性转发和链式返回类型；
    运行时动态拼装的方法仍按 best effort 处理，找不到时不猜同名方法。

## 0.0.3

- **切分支或改文件后，查询仍返回旧分支的行号**：原来按 3 秒节流的后台核对不会等待结果，首个查询仍可能读旧索引；现在每次定义、引用、实现和悬停前都 await mtime + size 增量核对，工作区和 Composer 外部源码有变化才重建映射并落盘，没有变化只做 stat 扫描。

## 0.0.2

- **新增文件大纲**：`textDocument/documentSymbol` 返回类/接口/Trait/枚举、方法、函数、
  属性、常量、枚举 case 的层级符号，位置是 UTF-16。
- **新增纯函数导出**：`dsh-lsp-php/symbols` 导出 `symbolsOfSource` / `flatSymbolsOfSource` /
  `documentSymbols` / `flatSymbols` / `prepareSymbols`（`flatSymbolsOfSource` 同时给
  `selectionLine`，跳转落在名字那一行）。
- 起因：调用方（`dsh-ide-window`）按「模块 → 包 → 类 → 方法」分组调用链时，LSP 的
  `findReferences` 只给位置、不给归属；旧实现靠正则猜归属，跨行签名/复杂返回类型会认错。

## 0.0.1

首个版本：

- 只读 PHP 语言服务器，实现 DSH `ctx.lsp` 的四个操作（definition / references /
  implementation / hover），位置编码 UTF-16，支持 `didOpen`/`didClose` 全量同步；
- tree-sitter PHP（0.24.2 wasm）解析：类/接口/Trait/枚举、方法、属性、常量、
  枚举 case、函数、顶层常量、Attribute、构造器提升、docblock；
- 定义：类型、方法、属性、常量、枚举 case、函数、全局常量、`use` 导入、局部变量；
- 引用：按接收者类型解析后匹配，方法按 override 契约合并，支持 `use ... as` 别名；
- 实现：接口/抽象类 → 具体子类型；Trait → 使用它的类；方法 → 覆盖；
- 悬停：签名 + FQN + 文件:行 + docblock；局部变量显示推断类型；
- 索引全部落在工作区之外，冷索引 3000 个文件约 0.8 秒，暖启动约 40ms；
- 跳过 `vendor/`，按 Composer autoload（classmap / PSR-4 / PSR-0 / files）按需解析
  外部类型，不执行 PHP；
- 增量刷新：mtime/size 未变的文件不重新解析；
- 测试：配置、解析、Composer、解析器、stdio 协议 e2e，含「工作区零写入」断言；
- 示例项目 `examples/php-web`（原生 PHP Web 应用，含 vendor 假包）用于端到端验证。

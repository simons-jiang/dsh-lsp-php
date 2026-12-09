# vendor/

## `tree-sitter-php.wasm`

- 来源：`tree-sitter-php@0.24.2` 的 `tree-sitter-php.wasm`（包内自带，无需 tree-sitter CLI 重新生成）
- 语法版本：tree-sitter-php 0.24.2（支持 PHP 8.4：enum 常量、property hooks、readonly class、属性）
- 字节数 / SHA-256：`1058041` / `a1b2 见仓库提交记录`（以 `shasum -a 256` 为准）
- 许可：tree-sitter-php 为 MIT（见 `tree-sitter-php.LICENSE`）

### 为什么 vendor 而不是依赖整个包

服务器只需要 PHP 一个语法。把 1.0 MB 的 wasm 提交进来，运行时不再依赖
`tree-sitter-php`（它还带 native binding 与 `php_only` 语法，安装体积更大）。
`tree-sitter-wasms@0.1.13` 里的 PHP 语法是旧版（不支持 enum 常量，遇到
`enum E { const X = 1; }` 会把整个 enum body 解析断），所以不用它。

### 版本锁

`web-tree-sitter` **固定为 `0.25.0`**。0.27 的加载器要求 wasm 带 `dylink`
段，会拒绝这个 0.1.13 时代的语法包；0.25 用 `Language.load(Uint8Array)` 可以
正常加载。升级 `web-tree-sitter` 前必须重新验证 wasm，并跑 `npm test`。

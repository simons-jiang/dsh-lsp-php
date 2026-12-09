# 评测

数据全部在本机实测，命令可复现：`node tools/bench.mjs --files 1000`。
项目是合成的（脚本生成），不是某个真实仓库，所以只用来回答「量级」问题：
冷索引多久、暖启动多快、索引多大、单次查询多少毫秒。

机器：Apple Silicon macOS，Node v26.8.1，`dsh-lsp-php@0.0.1`，语法
`tree-sitter-php@0.24.2` 的 wasm。

## 1. 合成项目

`tools/bench.mjs` 每个「服务」生成 3 个文件：

- `src/Bench/ServiceN.php`：6 个方法、构造器提升、Trait、docblock、对 Domain 的引用；
- `src/Domain/EntityN.php`：实体类；
- `src/Domain/RepositoryN.php`：接口 + 3 个方法。

`--files 1000` → **3001 个 PHP 文件 / 1.43 MB 源码**。

| 指标 | 数值 |
|---|---:|
| 冷索引（无缓存） | **818 ms** |
| 暖启动（加载缓存 + 后台核对 mtime） | **43 ms** |
| 索引文件（gzip） | **189 KB** |
| 索引原始 JSON | 7.96 MB |
| 索引 / 源码 | 约 13% |
| 进程 RSS（索引完成后） | 约 258 MB |
| 进程 RSS（一次引用查询后） | 约 286 MB |

## 2. 查询延迟

同一个 3001 文件项目，查询 `Service999::find` 的调用点：

| 操作 | 冷启动后 | 暖启动后 |
|---|---:|---:|
| definition（→ 接口 `Repository999::find`） | 2 ms | 1 ms |
| hover（签名 + FQN + docblock） | 1–2 ms | 1 ms |
| implementation（接口方法 → 实现类） | 0 ms | 0 ms |
| references（方法名 `find` 出现在 3001 个文件里） | 768 ms | 761 ms |

把 `find` 换成更独特的名字（比如 `checkout`）时，引用查询通常是个位数到几十毫秒；
上面的 0.77 s 是**最坏情况**：每个候选文件都要解析一遍语法树。5 秒预算 + 2000 条
上限保证它不会无限膨胀。

## 3. 示例项目（`examples/php-web`）

23 个 PHP 文件（含 `vendor/acme/money` 两个外部文件）：

| 指标 | 数值 |
|---|---:|
| 冷索引 | **45 ms** |
| 暖启动（读缓存） | **1 ms** |
| 索引文件 | **8.0 KB** |
| 外部闭包 | 2 个文件（`Money.php` + `helpers.php`） |
| 定义/悬停/实现 | 0–2 ms |

示例项目覆盖的导航场景（`npm test` 里都有断言）：

- 接口方法调用 → 接口声明；接口方法 → 实现类；
- Trait 方法；枚举 case、枚举常量、枚举方法；
- 构造器提升属性 `$this->repository`；
- 模板里的 `/** @var Order $order */` 与 `foreach ($orders as $order)`；
- 外部 `Money` 类（classmap）、外部函数 `money_from_yuan`（autoload files）；
- `use App\Order as O;` 别名引用；
- `Money::zero()` → 外部类与静态方法；`$order->total()->cents()` 链式返回类型。

## 4. 安装体积

| 项 | 数值 |
|---|---:|
| npm tarball | 152 KB |
| 解包后（含 wasm 1.03 MB） | 1.2 MB |
| `node_modules`（vscode-languageserver + web-tree-sitter 等 6 个包） | 7.4 MB |
| PHP 运行时 | 0 |
| Composer / `composer install` | 0 |

对比：JetBrains 系 PHP 支持的安装体积在 GB 级、需要 IDE 授权；phpactor 需要 PHP
运行时并会往项目里写缓存。这里把这些都去掉了，代价是只做四个只读操作。

## 5. 不做的事（评测口径）

- 不做类型检查/诊断，所以没有「错误检出率」可谈；
- 不做补全/重命名/格式化/Code Action；
- 不做跨进程常驻：每次 DSH 启动按需拉起，空闲不占资源；
- 不把 `vendor/` 建进索引：只按 Composer autoload 解析被引用到的类型闭包。

## 6. 复现

```bash
npm test                                   # 功能 + 协议 + 零写入断言
node tools/bench.mjs --files 1000          # 本文表格
node tools/bench.mjs --files 100 --dir /tmp/php-bench-small
```

`tools/bench.mjs` 会在 `/tmp/dsh-lsp-php-bench` 生成项目、在
`/tmp/dsh-lsp-php-bench-index` 放索引；两个目录都可以随时删。

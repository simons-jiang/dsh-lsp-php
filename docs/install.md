# 安装

`dsh-lsp-php` 是一个纯 Node 的 stdio 语言服务器。DSH 通过
[`dsh-lsp-stdio`](https://www.npmjs.com/package/@deepseek-ai/dsh-lsp-stdio) 启动它，
所以安装 = 「装 npm 包 + 在 profile 里登记一个 server」，不需要 PHP 运行时。

## 1. 安装 npm 包

```bash
npm install -g dsh-lsp-php
```

记下两个绝对路径：

```bash
which node                              # Node 可执行文件
npm root -g                             # 全局包目录，服务器入口在 <目录>/dsh-lsp-php/bin/dsh-lsp-php.mjs
```

> 也可以不装全局：`npm install dsh-lsp-php --prefix ~/.local/lib/dsh-php`，
> 入口就是 `~/.local/lib/dsh-php/node_modules/dsh-lsp-php/bin/dsh-lsp-php.mjs`。
> 用 DSH 自带的 Node 也行（macOS 桌面端：
> `/Applications/DeepSeek Harness.app/Contents/Resources/runtime/primary-runtime/dependencies/node/bin/node`）。

包版本要求 Node ≥ 20。`vscode-languageserver`、`web-tree-sitter` 会随包安装。

## 2. 在 DSH profile 里登记 server

编辑当前 profile 的 `cordis.patch.yml`：

- macOS / Linux：`~/.dsh/profiles/<profile>/cordis.patch.yml`
- Windows：`%USERPROFILE%\.dsh\profiles\<profile>\cordis.patch.yml`

（桌面端用 `desktop`，Web 用 `web`。正在跑哪个 profile，看 DSH 进程参数或 profile 目录。）

### 情况 A：profile 里还没有 lsp 配置

在文件末尾追加：

```yaml
- insert:
    - id: lsp
      name: "@deepseek-ai/dsh-lsp"
    - id: lsp-stdio
      name: "@deepseek-ai/dsh-lsp-stdio"
      config:
        servers:
          php:
            command: /Users/you/.nvm/versions/node/v22.14.0/bin/node
            args:
              - /Users/you/.nvm/versions/node/v22.14.0/lib/node_modules/dsh-lsp-php/bin/dsh-lsp-php.mjs
              - --stdio
            extensionToLanguage:
              ".php": php
              ".phtml": php
            initializationOptions:
              indexDir: /Users/you/.dsh/lsp-data/dsh-lsp-php
            maxDocumentBytes: 4000000
```

### 情况 B：profile 里已经有 `lsp` / `lsp-stdio`（装了 Java/TypeScript 支持）

不要重复 `insert` 同 id 的条目，直接在**已有的** `lsp-stdio` 的 `servers` 下加 `php:`
这一项：

```yaml
- id: lsp-stdio
  config:
    servers:
      # ...原有的 json / java / typescript...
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

### 字段说明

| 字段 | 说明 |
|---|---|
| `command` | Node 绝对路径。不要写 `node`（GUI 进程的 PATH 往往不含 nvm/homebrew） |
| `args` | 服务器入口 + `--stdio` |
| `extensionToLanguage` | `.php`、`.phtml` → 语言 id `php` |
| `indexDir` | 索引根目录，**必须是绝对路径**，且不要放在项目里 |
| `maxDocumentBytes` | 查询文件的大小上限；默认 4 MB，按需调大 |

Windows 路径用正斜杠最省事（YAML 里反斜杠是转义符）：

```yaml
command: C:/Program Files/nodejs/node.exe
args:
  - C:/Users/you/AppData/Roaming/npm/node_modules/dsh-lsp-php/bin/dsh-lsp-php.mjs
  - --stdio
initializationOptions:
  indexDir: C:/Users/you/.dsh/lsp-data/dsh-lsp-php
```

## 3. 重启 DSH

语言服务器进程不会热替换：**完全退出 DSH 再启动**。之后打开任意 `.php` 文件，
第一次查询会建索引（状态栏/日志里能看到短暂的等待），索引落在 `indexDir`。

## 4. 验证

在 `dsh-ide-window` 里打开一个 PHP 文件：

1. **定义**：双击 `$this->repository->all()` 里的 `all`，应跳到
   `OrderRepositoryInterface::all()`；
2. **实现**：在接口方法上打开「实现」，应列出 `InMemoryOrderRepository::all()`；
3. **引用**：`⌘+单击`（Windows `Ctrl+单击`）接口方法，用法弹层里应包含实现类的调用方；
4. **悬停**：方法声明上悬停，应看到签名、`FQN`、`文件:行` 与 docblock。

如果失败，先确认：

- `~/.dsh/logs/` 或 DSH 控制台里有没有 `dsh-lsp-php` 的 stderr；
- `command` 路径是否真实存在、可执行；
- `args` 里的入口路径是否指向 `bin/dsh-lsp-php.mjs`（不是包根目录）；
- profile 改完是否重启过；
- 文件是否在工作区里（DSH seam 只允许查询工作区内文件）。

## 5. 调优

| 场景 | 建议 |
|---|---|
| 仓库很大（> 2 万 PHP 文件） | 调小 `maxFiles`，或把 `docs`、`fixtures` 之类目录加进 `excludes` |
| 不想解析框架源码 | `composer: false`（定义/悬停只覆盖工作区） |
| 框架类很大 | 调大 `externalLimit`（默认 6000）；冷索引会变慢 |
| 引用查询太慢 | 调小 `timeoutMs`/`maxResults`；同名方法散布很广时这是预期行为 |
| 索引目录想换位置 | 改 `indexDir` 后重启；旧目录可以手动删 |

索引目录结构：

```
~/.dsh/lsp-data/dsh-lsp-php/
└── <rootUri 的 sha1 前 16 位>/
    ├── index.json.gz
    └── manifest.json
```

删掉对应目录 = 下次冷启动重建；不会影响项目文件。

## 6. 卸载

1. 从 `cordis.patch.yml` 删掉 `php` 条目（或整段 `insert`）；
2. 重启 DSH；
3. `npm uninstall -g dsh-lsp-php`；
4. 可选：`rm -rf ~/.dsh/lsp-data/dsh-lsp-php`。

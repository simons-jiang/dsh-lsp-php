# 与 dsh-ide-window / DSH LSP seam 的对接

`dsh-ide-window` 不直接讲 LSP：它通过宿主路由 `POST /dsh-ide/lsp` 调 `ctx.lsp`，
DSH 的 `@deepseek-ai/dsh-lsp-stdio` 再按扩展名选 provider、拉起一个 stdio 服务器进程。
`dsh-lsp-php` 要实现的就是这个 seam 的四个操作。

## 1. seam 对服务器的硬要求

来自 `@deepseek-ai/dsh-lsp-stdio` 的实现（`lib/index.js`）：

| 要求 | 说明 | 本服务器的实现 |
|---|---|---|
| `positionEncoding` | 只接受 `utf-16`（未声明时默认也是 utf-16） | `positionEncoding: 'utf-16'` |
| 四个 provider 能力 | `definitionProvider` / `referencesProvider` / `implementationProvider` / `hoverProvider` | 全部 `true` |
| 临时打开 | `textDocumentSync` 必须是 kind 1/2，或 options 形式里 `openClose: true` | `{ openClose: true, change: Full }` |
| 查询生命周期 | 每次查询：`didOpen`（**整份文本**）→ 请求 → `didClose` | 不依赖文档长期打开 |
| `findReferences` | 带 `context: { includeDeclaration: true }` | 结果恒包含声明 |
| 结果形状 | `Location` 或 `LocationLink`（`targetUri` + `targetSelectionRange`）；`Hover.contents` 支持 `MarkupContent` | `Location[]` + `{ kind: 'markdown' }` |
| 查询顺序 | 同一 workspace 的查询串行；不同 workspace 并行 | 无跨请求共享可变状态 |
| 取消 | 宿主可能发 `$/cancelRequest` | 请求本身很快；引用受时间预算约束 |
| 文件范围 | 宿主只发送工作区内的文件（`LSP_FILE_OUTSIDE_WORKSPACE` 由宿主拦截） | 索引根 = workspace 根 |

`initialize` 立即返回，索引在后台构建/加载；查询 handler 先 `await ready`，
所以握手不会被大工程首次索引拖住。

## 2. 一个查询的完整链路

```
浏览器（dsh-ide-window）
  ideLspQuery({ operation, filePath, workspaceRoot, position })
    → 宿主路由 POST /dsh-ide/lsp
      → ctx.lsp.request(operation, …)
        → dsh-lsp-stdio：
             ctx.fs 读整份源码
             textDocument/didOpen { uri, languageId: 'php', version: 1, text }
             textDocument/{definition|references|implementation|hover}
             textDocument/didClose
        → dsh-lsp-php：
             contexts.getByUri(uri, text)（didOpen 文本）
             symbolAt → resolveTargets → resolveDefinition / … / hoverAt
    ← 规范化成 { path, line, character }（宿主转成工作区相对路径、1 基行号）
```

位置在协议层是 **0 基 UTF-16**；`dsh-ide-window` 在宿主路由里转成 1 基行号再给浏览器。

## 3. 功能对应

| dsh-ide-window 功能 | 用到的 seam 操作 | 本服务器的行为 |
|---|---|---|
| 双击跳定义 | definition，空结果时 implementation 兜底（仅方法） | 类/方法/属性/常量/枚举 case/函数/变量/import |
| `⌘+单击` 用法树 / 调用链 | references | 方法按 override 契约合并；别名 import 也算候选 |
| 接口/抽象方法「实现」 | implementation | 子类型闭包里的同名方法 |
| 类型「实现」 | implementation | 具体类/枚举；Trait 返回使用它的类 |
| 悬停 | hover | 签名 + FQN + 文件:行 + docblock |
| Code Vision「N 个用法 · M 个实现」 | references + implementation | 同一套解析 |
| 「服务器不支持」提示 | JSON-RPC 错误 | 四个能力全部声明，不会返回 `-32601` |

`dsh-ide-window` 的 Java 专属文本兜底（`ideJavaFallbacksApply`）对 `.php` 不生效，
所以 PHP 的导航**完全依赖**本服务器；解析不出来时前端会如实显示「未找到定义」，
这也是本服务器在接收者推断上宁可保守也不猜同名方法的原因。

## 4. profile 配置

```yaml
- id: lsp-stdio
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

- `languageId` 会按 `extensionToLanguage` 映射成 `php`；
- `initializationOptions` 原样透传；
- `maxDocumentBytes` 是宿主侧的单文件上限（超了宿主直接报 `FS_TOO_LARGE`，
  不会走到服务器）。

逐步安装与验证见 [install.md](install.md)。

## 5. 已知的 IDE 侧缺口

这些不影响导航，属于 `dsh-ide-window` 自身的小改动：

1. **设置页「语言服务」目录没有 PHP 条目**：那个目录是给「需要手动安装的第三方服务器」
   准备的引导；PHP 和 Java 一样是 profile 里直接接好的，所以不在目录里。若要让设置页
   显示 PHP 状态，需要在 `src/client/57-lsp-servers.js` 的 `IDE_LSP_SERVERS` 里加一条。
2. **PHP 语法着色**：`.php` 已能被识别和打开，但 `src/client/10-core.js` 的关键字表
   还没有 PHP（目前只有字符串、注释、数字等通用着色）。加一张 `IDE_KEYWORDS_PHP` +
   `ideKeywordsOf` 的 `case 'php'` 即可。
3. **版本检查/一键更新**：设置页的「检查更新」目前只认 `dsh-lsp-java`；PHP 走 npm
   手动升级。

## 6. 排查

- 服务器日志：只写 stderr，DSH 会保留尾部并附在查询错误信息里；
- 索引是否建好：看 `~/.dsh/lsp-data/dsh-lsp-php/<id>/manifest.json` 的
  `fileCount` / `updatedAt`；
- 怀疑是 provider 没接上：`ctx.lsp` 没挂载时宿主报小写 `lsp-unavailable`，
  有 seam 但没有 PHP provider 时是大写 `LSP_UNAVAILABLE — no LSP provider handles …`；
- 索引太大或太慢：见 [install.md](install.md) 的「调优」。

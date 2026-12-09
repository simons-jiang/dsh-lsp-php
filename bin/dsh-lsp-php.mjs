#!/usr/bin/env node
/**
 * `dsh-lsp-php` 的可执行入口。
 *
 * 由 `dsh-lsp-stdio` 以 `node bin/dsh-lsp-php.mjs --stdio` 启动；languageserver
 * 自己识别 `--stdio`，这里只负责加载入口模块。
 */

import '../src/main.mjs'

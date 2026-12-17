/**
 * LSP 入口：stdio 连接、能力声明、文档同步与四个只读 handler。
 *
 * `initialize` 立即返回，索引在后台构建；查询侧 await `state.ready`，
 * 这样握手不会被大工程的首次索引拖住。
 */

import {
  createConnection,
  ProposedFeatures,
  TextDocuments,
  TextDocumentSyncKind,
} from 'vscode-languageserver/node'
import { TextDocument } from 'vscode-languageserver-textdocument'
import {
  indexDirFor,
  normalizeOptions,
  rootPathOf,
  workspaceFolderUri,
} from './config.mjs'
import { createService } from './service.mjs'
import { logError, logInfo } from './log.mjs'

const SERVER_NAME = 'dsh-lsp-php'
const SERVER_VERSION = '0.0.2'

/** 语义查询四个能力 + 文件大纲；`openClose` 是 seam 做临时打开查询的硬要求。 */
const CAPABILITIES = {
  positionEncoding: 'utf-16',
  textDocumentSync: {
    openClose: true,
    change: TextDocumentSyncKind.Full,
  },
  definitionProvider: true,
  referencesProvider: true,
  implementationProvider: true,
  hoverProvider: true,
  // 文件大纲：调用方分组「类 → 方法 → 调用点」时用它回答「这一行属于谁」。
  documentSymbolProvider: true,
}

const connection = createConnection(ProposedFeatures.all)
const documents = new TextDocuments(TextDocument)

const state = {
  rootUri: '',
  rootPath: '',
  indexDir: '',
  config: normalizeOptions(undefined),
  service: undefined,
  ready: undefined,
}

connection.onInitialize((params) => {
  const rootUri = workspaceFolderUri(params)
  const rootPath = rootPathOf(rootUri)
  const config = normalizeOptions(params?.initializationOptions)
  state.rootUri = rootUri
  state.rootPath = rootPath
  state.config = config
  state.indexDir = rootPath === '' ? '' : indexDirFor(config, rootPath, rootUri)
  logInfo(`initialize root=${rootPath === '' ? '(none)' : rootPath} indexDir=${state.indexDir === '' ? '(none)' : state.indexDir}`)

  state.service = createService({
    rootPath,
    rootUri,
    indexDir: state.indexDir,
    config,
    documents,
  })
  state.ready = state.service.warmUp().catch((error) => {
    logError('index warm-up failed', error)
  })

  return {
    capabilities: CAPABILITIES,
    serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
  }
})

connection.onInitialized(() => {
  logInfo('initialized')
})

connection.onShutdown(() => {
  state.service?.dispose()
  logInfo('shutdown')
  return null
})

connection.onExit(() => {
  process.exit(0)
})

documents.onDidOpen(({ document }) => {
  logInfo(`didOpen ${document.uri} (${document.getText().length} chars)`)
})

documents.onDidClose(({ document }) => {
  logInfo(`didClose ${document.uri}`)
})

connection.onDefinition(async (params) => {
  if (state.service === undefined) return null
  await state.ready
  return state.service.definition(params)
})

connection.onReferences(async (params) => {
  if (state.service === undefined) return null
  await state.ready
  return state.service.references(params)
})

connection.onImplementation(async (params) => {
  if (state.service === undefined) return null
  await state.ready
  return state.service.implementation(params)
})

connection.onHover(async (params) => {
  if (state.service === undefined) return null
  await state.ready
  return state.service.hover(params)
})

connection.onDocumentSymbol(async (params) => {
  if (state.service === undefined) return null
  // 大纲只解析一个文件，不依赖工作区索引，所以不等 `state.ready`。
  return state.service.documentSymbol(params)
})

documents.listen(connection)
connection.listen()

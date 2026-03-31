import fs from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { spawn } from 'node:child_process'
import { pathToFileURL } from 'node:url'

const LEGACY_PROTOCOL_VERSION =
  process.env.NANO_CLAUDE_CODE_MCP_PROTOCOL_VERSION ??
  process.env.NANOCLAUDECODE_MCP_PROTOCOL_VERSION ?? '2024-11-05'
const STREAMABLE_HTTP_PROTOCOL_VERSION =
  process.env.NANO_CLAUDE_CODE_MCP_HTTP_PROTOCOL_VERSION ??
  process.env.NANOCLAUDECODE_MCP_HTTP_PROTOCOL_VERSION ?? '2025-03-26'

export async function loadMcpConfig(workspaceRoot, explicitPath = null) {
  const primaryConfigPath =
    explicitPath ?? path.join(workspaceRoot, '.nano-claude-code', 'mcp.json')
  const legacyConfigPath = path.join(workspaceRoot, '.nanoclaudecode', 'mcp.json')

  const configPath = explicitPath
    ? primaryConfigPath
    : (await readExistingPath(primaryConfigPath, legacyConfigPath)) ?? primaryConfigPath

  let raw
  try {
    raw = await fs.readFile(configPath, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return {
        configPath,
        servers: {},
      }
    }
    throw error
  }

  const parsed = JSON.parse(raw)
  return {
    configPath,
    servers: parsed.servers ?? {},
  }
}

export class MCPManager {
  constructor({ workspaceRoot, configPath, serverConfigs, ui }) {
    this.workspaceRoot = workspaceRoot
    this.configPath = configPath
    this.serverConfigs = serverConfigs
    this.ui = ui
    this.clients = new Map()
    this.toolMap = new Map()
  }

  async start() {
    for (const [serverName, config] of Object.entries(this.serverConfigs)) {
      const client = createClient({
        serverName,
        config,
        workspaceRoot: this.workspaceRoot,
      })
      await client.start()
      this.clients.set(serverName, client)
    }

    await this.refreshToolCache()
  }

  async close() {
    await Promise.all([...this.clients.values()].map(client => client.close()))
  }

  async refreshToolCache() {
    this.toolMap.clear()
    for (const [serverName, client] of this.clients.entries()) {
      const tools = await client.listTools()
      for (const tool of tools) {
        const name = mcpToolName(serverName, tool.name)
        this.toolMap.set(name, {
          serverName,
          toolName: tool.name,
          description: tool.description ?? '',
          inputSchema: tool.inputSchema ?? {
            type: 'object',
            properties: {},
          },
        })
      }
    }
  }

  hasDynamicTool(name) {
    return this.toolMap.has(name)
  }

  getToolDefinitions() {
    return [...this.toolMap.entries()].map(([name, metadata]) => ({
      name,
      description: `[MCP:${metadata.serverName}] ${metadata.description || metadata.toolName}`,
      input_schema: metadata.inputSchema,
    }))
  }

  getSummary() {
    return {
      servers: this.clients.size,
      tools: this.toolMap.size,
    }
  }

  async callDynamicTool(name, input) {
    const metadata = this.toolMap.get(name)
    if (!metadata) {
      throw new Error(`Unknown MCP tool: ${name}`)
    }
    const client = this.clients.get(metadata.serverName)
    if (!client) {
      throw new Error(`Missing MCP client: ${metadata.serverName}`)
    }
    const result = await client.callTool(metadata.toolName, input)
    return {
      server: metadata.serverName,
      tool: metadata.toolName,
      result,
    }
  }

  async listResources(serverName = null) {
    const targets = serverName
      ? [[serverName, this.getClient(serverName)]]
      : [...this.clients.entries()]

    const resources = []
    for (const [name, client] of targets) {
      const result = await client.listResources()
      for (const resource of result) {
        resources.push({
          server: name,
          ...resource,
        })
      }
    }
    return resources
  }

  async readResource(serverName, uri) {
    const client = this.getClient(serverName)
    const result = await client.readResource(uri)
    return {
      server: serverName,
      uri,
      contents: result.contents ?? [],
    }
  }

  async listPrompts(serverName = null) {
    const targets = serverName
      ? [[serverName, this.getClient(serverName)]]
      : [...this.clients.entries()]

    const prompts = []
    for (const [name, client] of targets) {
      const result = await client.listPrompts()
      for (const prompt of result) {
        prompts.push({
          server: name,
          ...prompt,
        })
      }
    }
    return prompts
  }

  async getPrompt(serverName, name, args = {}) {
    const client = this.getClient(serverName)
    const result = await client.getPrompt(name, args)
    return {
      server: serverName,
      name,
      ...result,
    }
  }

  getClient(serverName) {
    const client = this.clients.get(serverName)
    if (!client) {
      throw new Error(`Unknown MCP server: ${serverName}`)
    }
    return client
  }
}

class MCPClientBase {
  constructor({ serverName, config, workspaceRoot }) {
    this.serverName = serverName
    this.config = config
    this.workspaceRoot = workspaceRoot
    this.pending = new Map()
    this.nextId = 1
    this.sessionId = null
    this.protocolVersion = resolveProtocolVersion(config)
  }

  async start() {
    await this.transportStart()
    const initializeResult = await this.request('initialize', {
      protocolVersion: this.protocolVersion,
      capabilities: {
        roots: {
          listChanged: false,
        },
      },
      clientInfo: {
        name: 'nano-claude-code',
        version: '0.1.0',
      },
    })

    this.serverInfo = initializeResult.serverInfo ?? null
    this.capabilities = initializeResult.capabilities ?? {}
    await this.notify('notifications/initialized', {})
  }

  async close() {
    for (const { reject } of this.pending.values()) {
      reject(new Error(`MCP server ${this.serverName} closed`))
    }
    this.pending.clear()
    await this.transportClose()
  }

  async listTools() {
    return paginate(async cursor => {
      const result = await this.request('tools/list', cursor ? { cursor } : {})
      return {
        items: result.tools ?? [],
        nextCursor: result.nextCursor ?? null,
      }
    })
  }

  async callTool(name, args) {
    return this.request('tools/call', {
      name,
      arguments: args,
    })
  }

  async listResources() {
    return paginate(async cursor => {
      const result = await this.request(
        'resources/list',
        cursor ? { cursor } : {},
      )
      return {
        items: result.resources ?? [],
        nextCursor: result.nextCursor ?? null,
      }
    })
  }

  async readResource(uri) {
    return this.request('resources/read', { uri })
  }

  async listPrompts() {
    return paginate(async cursor => {
      const result = await this.request('prompts/list', cursor ? { cursor } : {})
      return {
        items: result.prompts ?? [],
        nextCursor: result.nextCursor ?? null,
      }
    })
  }

  async getPrompt(name, args) {
    return this.request('prompts/get', {
      name,
      arguments: args,
    })
  }

  async request(method, params) {
    const id = this.nextId++
    const payload = {
      jsonrpc: '2.0',
      id,
      method,
      params,
    }

    const pending = new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
    })
    try {
      await this.sendRequestMessage(payload)
    } catch (error) {
      this.pending.delete(id)
      throw error
    }
    return pending
  }

  async notify(method, params) {
    await this.sendNotificationMessage({
      jsonrpc: '2.0',
      method,
      params,
    })
  }

  async sendResponse(id, result, error = null) {
    const payload = error
      ? {
          jsonrpc: '2.0',
          id,
          error,
        }
      : {
          jsonrpc: '2.0',
          id,
          result,
        }
    await this.sendResponseMessage(payload)
  }

  handleIncomingMessage(message) {
    if (Array.isArray(message)) {
      for (const item of message) {
        this.handleIncomingMessage(item)
      }
      return
    }

    if (Object.hasOwn(message, 'id') && !Object.hasOwn(message, 'method')) {
      const pending = this.pending.get(message.id)
      if (!pending) {
        return
      }
      this.pending.delete(message.id)
      if (message.error) {
        pending.reject(
          new Error(
            `MCP ${this.serverName} error ${message.error.code}: ${message.error.message}`,
          ),
        )
      } else {
        pending.resolve(message.result)
      }
      return
    }

    if (message.method && Object.hasOwn(message, 'id')) {
      void this.handleServerRequest(message)
    }
  }

  async handleServerRequest(message) {
    switch (message.method) {
      case 'roots/list':
        await this.sendResponse(message.id, {
          roots: [
            {
              uri: pathToFileURL(this.workspaceRoot).href,
              name: path.basename(this.workspaceRoot),
            },
          ],
        })
        return
      default:
        await this.sendResponse(message.id, null, {
          code: -32601,
          message: `Unsupported client method: ${message.method}`,
        })
    }
  }
}

class MCPStdioClient extends MCPClientBase {
  constructor(args) {
    super(args)
    this.buffer = Buffer.alloc(0)
    this.child = null
  }

  async transportStart() {
    const child = spawn(this.config.command, this.config.args ?? [], {
      cwd: resolveCommandCwd(this.workspaceRoot, this.config.cwd),
      env: {
        ...process.env,
        ...(this.config.env ?? {}),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    this.child = child
    child.stdout.on('data', chunk => this.handleData(chunk))
    child.stderr.on('data', chunk => {
      const text = chunk.toString('utf8').trim()
      if (text) {
        this.lastStderr = text
      }
    })
    child.on('exit', (code, signal) => {
      const error = new Error(
        `MCP server ${this.serverName} exited (code=${code}, signal=${signal})`,
      )
      for (const { reject } of this.pending.values()) {
        reject(error)
      }
      this.pending.clear()
    })
  }

  async transportClose() {
    if (!this.child) {
      return
    }
    this.child.kill()
    this.child = null
  }

  async sendRequestMessage(payload) {
    this.writeMessage(payload)
  }

  async sendNotificationMessage(payload) {
    this.writeMessage(payload)
  }

  async sendResponseMessage(payload) {
    this.writeMessage(payload)
  }

  writeMessage(payload) {
    if (!this.child?.stdin) {
      throw new Error(`MCP server ${this.serverName} is not running`)
    }
    const body = JSON.stringify(payload)
    const header = `Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n`
    this.child.stdin.write(header)
    this.child.stdin.write(body)
  }

  handleData(chunk) {
    this.buffer = Buffer.concat([this.buffer, Buffer.from(chunk)])
    while (true) {
      const headerEnd = this.buffer.indexOf('\r\n\r\n')
      if (headerEnd === -1) {
        return
      }

      const headerText = this.buffer.slice(0, headerEnd).toString('utf8')
      const contentLengthMatch = headerText.match(/Content-Length:\s*(\d+)/i)
      if (!contentLengthMatch) {
        throw new Error(`Invalid MCP frame from ${this.serverName}`)
      }
      const contentLength = Number.parseInt(contentLengthMatch[1], 10)
      const frameEnd = headerEnd + 4 + contentLength
      if (this.buffer.length < frameEnd) {
        return
      }

      const body = this.buffer.slice(headerEnd + 4, frameEnd).toString('utf8')
      this.buffer = this.buffer.slice(frameEnd)
      this.handleIncomingMessage(JSON.parse(body))
    }
  }
}

class MCPStreamableHttpClient extends MCPClientBase {
  constructor(args) {
    super(args)
    this.endpoint = this.config.url
  }

  async transportStart() {}

  async transportClose() {
    if (!this.sessionId) {
      return
    }
    try {
      await fetch(this.endpoint, {
        method: 'DELETE',
        headers: this.buildHeaders({
          accept: 'application/json, text/event-stream',
          includeSession: true,
        }),
      })
    } catch {}
  }

  async sendRequestMessage(payload) {
    const response = await fetch(this.endpoint, {
      method: 'POST',
      headers: this.buildHeaders({
        accept: 'application/json, text/event-stream',
        contentType: 'application/json',
        includeSession: true,
      }),
      body: JSON.stringify(payload),
    })
    this.captureSessionId(response)
    await this.consumeHttpResponse(response)
  }

  async sendNotificationMessage(payload) {
    await this.postOneWay(payload)
  }

  async sendResponseMessage(payload) {
    await this.postOneWay(payload)
  }

  buildHeaders({ accept, contentType, includeSession }) {
    const headers = {
      accept,
      ...normalizeHeaderKeys(this.config.headers),
    }
    if (contentType) {
      headers['content-type'] = contentType
    }
    if (includeSession && this.sessionId) {
      headers['mcp-session-id'] = this.sessionId
    }
    return headers
  }

  captureSessionId(response) {
    const sessionId = response.headers.get('mcp-session-id')
    if (sessionId) {
      this.sessionId = sessionId
    }
  }

  async consumeHttpResponse(response) {
    const contentType = response.headers.get('content-type') ?? ''
    if (!response.ok) {
      const body = await response.text()
      throw new Error(
        `MCP HTTP ${this.serverName} returned ${response.status}: ${body.slice(0, 1000)}`,
      )
    }

    if (response.status === 202 || response.status === 204) {
      return
    }

    if (contentType.includes('application/json')) {
      const message = await response.json()
      this.handleIncomingMessage(message)
      return
    }

    if (contentType.includes('text/event-stream')) {
      await consumeSseStream(response, async event => {
        if (event.data) {
          this.handleIncomingMessage(JSON.parse(event.data))
        }
      })
      return
    }

    const body = await response.text()
    throw new Error(
      `Unsupported MCP HTTP content-type from ${this.serverName}: ${contentType || 'none'} ${body.slice(0, 500)}`,
    )
  }

  async postOneWay(payload) {
    const response = await fetch(this.endpoint, {
      method: 'POST',
      headers: this.buildHeaders({
        accept: 'application/json, text/event-stream',
        contentType: 'application/json',
        includeSession: true,
      }),
      body: JSON.stringify(payload),
    })
    this.captureSessionId(response)
    if (response.status === 202 || response.status === 204) {
      return
    }
    if (!response.ok) {
      const body = await response.text()
      throw new Error(
        `MCP HTTP ${this.serverName} returned ${response.status}: ${body.slice(0, 1000)}`,
      )
    }

    const contentType = response.headers.get('content-type') ?? ''
    if (contentType.includes('application/json')) {
      const message = await response.json()
      this.handleIncomingMessage(message)
      return
    }
    if (contentType.includes('text/event-stream')) {
      await consumeSseStream(response, async event => {
        if (event.data) {
          this.handleIncomingMessage(JSON.parse(event.data))
        }
      })
    }
  }
}

class MCPLegacySseClient extends MCPClientBase {
  constructor(args) {
    super(args)
    this.streamUrl = this.config.url
    this.postUrl = null
    this.sseAbortController = null
    this.endpointReady = null
  }

  async transportStart() {
    const controller = new AbortController()
    this.sseAbortController = controller
    let resolveEndpoint
    let rejectEndpoint
    this.endpointReady = new Promise((resolve, reject) => {
      resolveEndpoint = resolve
      rejectEndpoint = reject
    })

    const response = await fetch(this.streamUrl, {
      method: 'GET',
      headers: {
        accept: 'text/event-stream',
        ...normalizeHeaderKeys(this.config.headers),
      },
      signal: controller.signal,
    })

    if (!response.ok) {
      const body = await response.text()
      throw new Error(
        `Legacy MCP SSE ${this.serverName} returned ${response.status}: ${body.slice(0, 1000)}`,
      )
    }

    const consumePromise = consumeSseStream(response, async event => {
      if (event.event === 'endpoint') {
        this.postUrl = new URL(event.data, this.streamUrl).toString()
        resolveEndpoint(this.postUrl)
        return
      }
      if (event.data) {
        this.handleIncomingMessage(JSON.parse(event.data))
      }
    })

    consumePromise.catch(error => {
      rejectEndpoint(error)
      if (error.name !== 'AbortError') {
        for (const { reject } of this.pending.values()) {
          reject(error)
        }
        this.pending.clear()
      }
    })

    await this.endpointReady
  }

  async transportClose() {
    this.sseAbortController?.abort()
  }

  async sendRequestMessage(payload) {
    await this.post(payload)
  }

  async sendNotificationMessage(payload) {
    await this.post(payload)
  }

  async sendResponseMessage(payload) {
    await this.post(payload)
  }

  async post(payload) {
    await this.endpointReady
    const response = await fetch(this.postUrl, {
      method: 'POST',
      headers: {
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        ...normalizeHeaderKeys(this.config.headers),
      },
      body: JSON.stringify(payload),
    })

    if (response.status === 202 || response.status === 204) {
      return
    }
    if (!response.ok) {
      const body = await response.text()
      throw new Error(
        `Legacy MCP SSE ${this.serverName} returned ${response.status}: ${body.slice(0, 1000)}`,
      )
    }

    const contentType = response.headers.get('content-type') ?? ''
    if (contentType.includes('application/json')) {
      const message = await response.json()
      this.handleIncomingMessage(message)
    }
  }
}

function createClient({ serverName, config, workspaceRoot }) {
  const transport = normalizeTransport(config.transport)
  switch (transport) {
    case 'stdio':
      return new MCPStdioClient({ serverName, config, workspaceRoot })
    case 'http':
      if (!config.url) {
        throw new Error(`MCP server ${serverName} is missing "url"`)
      }
      return new MCPStreamableHttpClient({ serverName, config, workspaceRoot })
    case 'sse':
      if (!config.url) {
        throw new Error(`MCP server ${serverName} is missing "url"`)
      }
      return new MCPLegacySseClient({ serverName, config, workspaceRoot })
    default:
      throw new Error(`Unsupported MCP transport for ${serverName}: ${config.transport}`)
  }
}

function normalizeTransport(transport) {
  switch (transport ?? 'stdio') {
    case 'stdio':
      return 'stdio'
    case 'http':
    case 'streamable-http':
    case 'streamable_http':
      return 'http'
    case 'sse':
    case 'http+sse':
    case 'http_sse':
      return 'sse'
    default:
      return transport
  }
}

function resolveProtocolVersion(config) {
  if (config.protocolVersion) {
    return config.protocolVersion
  }
  return normalizeTransport(config.transport) === 'http'
    ? STREAMABLE_HTTP_PROTOCOL_VERSION
    : LEGACY_PROTOCOL_VERSION
}

function resolveCommandCwd(workspaceRoot, cwd) {
  if (!cwd) {
    return workspaceRoot
  }
  return path.resolve(workspaceRoot, cwd)
}

async function readExistingPath(...paths) {
  for (const candidate of paths) {
    try {
      await fs.access(candidate)
      return candidate
    } catch (error) {
      if (!error || error.code !== 'ENOENT') {
        throw error
      }
    }
  }
  return null
}

function mcpToolName(serverName, toolName) {
  return `mcp__${sanitizeName(serverName)}__${sanitizeName(toolName)}`
}

function sanitizeName(value) {
  return value.replace(/[^a-zA-Z0-9_-]/g, '_')
}

function normalizeHeaderKeys(headers) {
  if (!headers) {
    return {}
  }
  return Object.fromEntries(
    Object.entries(headers).map(([key, value]) => [key.toLowerCase(), String(value)]),
  )
}

async function paginate(loadPage) {
  const items = []
  let cursor = null
  while (true) {
    const page = await loadPage(cursor)
    items.push(...page.items)
    if (!page.nextCursor) {
      return items
    }
    cursor = page.nextCursor
  }
}

async function consumeSseStream(response, onEvent) {
  if (!response.body) {
    return
  }
  const decoder = new TextDecoder()
  let buffer = ''
  let event = createEmptySseEvent()

  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true })

    while (true) {
      const lineEnd = buffer.indexOf('\n')
      if (lineEnd === -1) {
        break
      }
      let line = buffer.slice(0, lineEnd)
      buffer = buffer.slice(lineEnd + 1)
      if (line.endsWith('\r')) {
        line = line.slice(0, -1)
      }

      if (line === '') {
        if (event.data !== '') {
          await onEvent({
            event: event.event || 'message',
            data: event.data.endsWith('\n') ? event.data.slice(0, -1) : event.data,
            id: event.id,
          })
        }
        event = createEmptySseEvent()
        continue
      }

      if (line.startsWith(':')) {
        continue
      }

      const colonIndex = line.indexOf(':')
      const field = colonIndex === -1 ? line : line.slice(0, colonIndex)
      const rawValue = colonIndex === -1 ? '' : line.slice(colonIndex + 1)
      const value = rawValue.startsWith(' ') ? rawValue.slice(1) : rawValue

      switch (field) {
        case 'event':
          event.event = value
          break
        case 'data':
          event.data += `${value}\n`
          break
        case 'id':
          event.id = value
          break
        default:
          break
      }
    }
  }

  if (event.data !== '') {
    await onEvent({
      event: event.event || 'message',
      data: event.data.endsWith('\n') ? event.data.slice(0, -1) : event.data,
      id: event.id,
    })
  }
}

function createEmptySseEvent() {
  return {
    event: '',
    data: '',
    id: '',
  }
}

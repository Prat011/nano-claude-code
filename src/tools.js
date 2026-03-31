import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const MAX_TOOL_TEXT = 20000
const APPROVAL_REQUIRED_TOOLS = new Set([
  'bash',
  'write_file',
  'edit_file',
  'apply_patch',
  'delegate_task',
  'mcp_list_resources',
  'mcp_read_resource',
  'mcp_list_prompts',
  'mcp_get_prompt',
])

export const TOOL_DEFINITIONS = [
  {
    name: 'bash',
    description:
      'Run a shell command in the workspace. Prefer rg for search and git for diff/status.',
    input_schema: {
      type: 'object',
      properties: {
        command: { type: 'string' },
        timeout_ms: { type: 'integer', minimum: 100, maximum: 120000 },
      },
      required: ['command'],
    },
  },
  {
    name: 'list_files',
    description:
      'List files and directories inside the workspace, optionally recursively.',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        recursive: { type: 'boolean' },
        max_entries: { type: 'integer', minimum: 1, maximum: 2000 },
      },
    },
  },
  {
    name: 'grep_files',
    description:
      'Search file contents with ripgrep inside the workspace and return matching lines.',
    input_schema: {
      type: 'object',
      properties: {
        pattern: { type: 'string' },
        path: { type: 'string' },
        max_matches: { type: 'integer', minimum: 1, maximum: 500 },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'read_file',
    description:
      'Read a text file inside the workspace. Returns a line-bounded slice.',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        start_line: { type: 'integer', minimum: 1 },
        end_line: { type: 'integer', minimum: 1 },
      },
      required: ['path'],
    },
  },
  {
    name: 'write_file',
    description:
      'Write a full file inside the workspace, creating parent directories if needed. Returns a structured diff.',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        content: { type: 'string' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'edit_file',
    description:
      'Replace text inside a file in the workspace. Use replace_all to replace every occurrence. Returns a structured diff.',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        old_string: { type: 'string' },
        new_string: { type: 'string' },
        replace_all: { type: 'boolean' },
      },
      required: ['path', 'old_string', 'new_string'],
    },
  },
  {
    name: 'apply_patch',
    description:
      'Apply one or more file edits using a small patch format. Supports Add File, Update File, Delete File, and Move to.',
    input_schema: {
      type: 'object',
      properties: {
        patch: { type: 'string' },
      },
      required: ['patch'],
    },
  },
  {
    name: 'delegate_task',
    description:
      'Run a focused subagent on a bounded task and return its summary.',
    input_schema: {
      type: 'object',
      properties: {
        task: { type: 'string' },
        context: { type: 'string' },
        max_turns: { type: 'integer', minimum: 1, maximum: 8 },
      },
      required: ['task'],
    },
  },
  {
    name: 'list_skills',
    description:
      'List all loaded skills and their short descriptions.',
    input_schema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'load_skill',
    description:
      'Load one skill by name and return its full SKILL.md contents.',
    input_schema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
      },
      required: ['name'],
    },
  },
  {
    name: 'mcp_list_resources',
    description:
      'List MCP resources exposed by configured MCP servers.',
    input_schema: {
      type: 'object',
      properties: {
        server: { type: 'string' },
      },
    },
  },
  {
    name: 'mcp_read_resource',
    description:
      'Read one MCP resource by server name and URI.',
    input_schema: {
      type: 'object',
      properties: {
        server: { type: 'string' },
        uri: { type: 'string' },
      },
      required: ['server', 'uri'],
    },
  },
  {
    name: 'mcp_list_prompts',
    description:
      'List MCP prompts exposed by configured MCP servers.',
    input_schema: {
      type: 'object',
      properties: {
        server: { type: 'string' },
      },
    },
  },
  {
    name: 'mcp_get_prompt',
    description:
      'Fetch one MCP prompt by server name and prompt name.',
    input_schema: {
      type: 'object',
      properties: {
        server: { type: 'string' },
        name: { type: 'string' },
        arguments: { type: 'object' },
      },
      required: ['server', 'name'],
    },
  },
  {
    name: 'web_search',
    description:
      'Search the web for current information and return a small result set with titles and URLs.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        max_results: { type: 'integer', minimum: 1, maximum: 10 },
      },
      required: ['query'],
    },
  },
  {
    name: 'web_fetch',
    description:
      'Fetch a specific web page and return a cleaned text extract.',
    input_schema: {
      type: 'object',
      properties: {
        url: { type: 'string' },
        max_chars: { type: 'integer', minimum: 1000, maximum: 100000 },
      },
      required: ['url'],
    },
  },
]

export function toolRequiresApproval(name) {
  return APPROVAL_REQUIRED_TOOLS.has(name) || name.startsWith('mcp__')
}

export function summarizeToolRequest(name, input) {
  switch (name) {
    case 'bash':
      return trimText(input.command ?? '', 600)
    case 'write_file':
      return `write ${input.path}`
    case 'edit_file':
      return `edit ${input.path}\nfind: ${trimText(input.old_string ?? '', 200)}`
    case 'apply_patch':
      return trimText(input.patch ?? '', 1200)
    case 'delegate_task':
      return trimText(
        [input.task, input.context].filter(Boolean).join('\n\n'),
        800,
      )
    case 'list_skills':
      return 'list loaded skills'
    case 'load_skill':
      return input.name ?? ''
    case 'mcp_list_resources':
    case 'mcp_list_prompts':
      return input.server ? `server=${input.server}` : 'all servers'
    case 'mcp_read_resource':
      return `${input.server} ${input.uri}`
    case 'mcp_get_prompt':
      return `${input.server} ${input.name}`
    case 'web_fetch':
      return input.url ?? ''
    case 'web_search':
      return input.query ?? ''
    default:
      if (name.startsWith('mcp__')) {
        return trimText(JSON.stringify(input, null, 2), 800)
      }
      return trimText(JSON.stringify(input, null, 2), 600)
  }
}

export async function executeTool(context, name, input) {
  try {
    if (context.mcpManager?.hasDynamicTool(name)) {
      return {
        ok: true,
        data: await context.mcpManager.callDynamicTool(name, input),
      }
    }

    switch (name) {
      case 'bash':
        return await runBash(context.workspaceRoot, input)
      case 'list_files':
        return { ok: true, data: await listFiles(context.workspaceRoot, input) }
      case 'grep_files':
        return await grepFiles(context.workspaceRoot, input)
      case 'read_file':
        return { ok: true, data: await readFile(context.workspaceRoot, input) }
      case 'write_file':
        return { ok: true, data: await writeFile(context.workspaceRoot, input) }
      case 'edit_file':
        return { ok: true, data: await editFile(context.workspaceRoot, input) }
      case 'apply_patch':
        return { ok: true, data: await applyPatch(context.workspaceRoot, input) }
      case 'delegate_task':
        return { ok: true, data: await delegateTask(context, input) }
      case 'list_skills':
        return { ok: true, data: await listSkills(context) }
      case 'load_skill':
        return { ok: true, data: await loadSkill(context, input) }
      case 'mcp_list_resources':
        return { ok: true, data: await listMcpResources(context, input) }
      case 'mcp_read_resource':
        return { ok: true, data: await readMcpResource(context, input) }
      case 'mcp_list_prompts':
        return { ok: true, data: await listMcpPrompts(context, input) }
      case 'mcp_get_prompt':
        return { ok: true, data: await getMcpPrompt(context, input) }
      case 'web_search':
        return { ok: true, data: await webSearch(input) }
      case 'web_fetch':
        return { ok: true, data: await webFetch(input) }
      default:
        return { ok: false, error: `Unknown tool: ${name}` }
    }
  } catch (error) {
    return {
      ok: false,
      error: describeError(error),
    }
  }
}

export function formatToolResult(result) {
  return JSON.stringify(compactToolResult(result), null, 2)
}

function resolveWorkspacePath(workspaceRoot, filePath = '.') {
  const resolved = path.resolve(workspaceRoot, filePath)
  const normalizedRoot = path.resolve(workspaceRoot)
  if (
    resolved !== normalizedRoot &&
    !resolved.startsWith(`${normalizedRoot}${path.sep}`)
  ) {
    throw new Error(`Path escapes workspace: ${filePath}`)
  }
  return resolved
}

async function runBash(workspaceRoot, input) {
  const timeout = input.timeout_ms ?? 20000
  try {
    const { stdout, stderr } = await execFileAsync(
      'bash',
      ['-lc', input.command],
      {
        cwd: workspaceRoot,
        timeout,
        maxBuffer: 8 * 1024 * 1024,
      },
    )
    return {
      ok: true,
      data: {
        stdout: trimText(stdout),
        stderr: trimText(stderr),
        exit_code: 0,
      },
    }
  } catch (error) {
    return {
      ok: false,
      error: describeError(error),
      data: {
        stdout: trimText(error.stdout ?? ''),
        stderr: trimText(error.stderr ?? ''),
        exit_code: error.code ?? null,
      },
    }
  }
}

async function listFiles(workspaceRoot, input) {
  const root = resolveWorkspacePath(workspaceRoot, input.path ?? '.')
  const recursive = input.recursive ?? true
  const maxEntries = input.max_entries ?? 200
  const results = []

  async function walk(current) {
    const entries = await fs.readdir(current, { withFileTypes: true })
    for (const entry of entries) {
      if (results.length >= maxEntries) {
        return
      }
      const absolute = path.join(current, entry.name)
      const relative = path.relative(workspaceRoot, absolute) || '.'
      results.push({
        path: relative,
        type: entry.isDirectory() ? 'directory' : 'file',
      })
      if (recursive && entry.isDirectory()) {
        await walk(absolute)
      }
    }
  }

  await walk(root)
  return {
    root: path.relative(workspaceRoot, root) || '.',
    entries: results,
    truncated: results.length >= maxEntries,
  }
}

async function grepFiles(workspaceRoot, input) {
  const searchRoot = resolveWorkspacePath(workspaceRoot, input.path ?? '.')
  const maxMatches = input.max_matches ?? 100
  try {
    const { stdout } = await execFileAsync(
      'rg',
      [
        '-n',
        '--hidden',
        '--glob',
        '!node_modules',
        '--glob',
        '!.git',
        '--max-count',
        String(maxMatches),
        input.pattern,
        searchRoot,
      ],
      {
        cwd: workspaceRoot,
        timeout: 20000,
        maxBuffer: 8 * 1024 * 1024,
      },
    )
    return {
      ok: true,
      data: {
        matches: trimText(stdout),
      },
    }
  } catch (error) {
    const stderr = trimText(error.stderr ?? '')
    const stdout = trimText(error.stdout ?? '')
    if (error.code === 1) {
      return {
        ok: true,
        data: {
          matches: '',
          note: 'No matches found.',
        },
      }
    }
    return {
      ok: false,
      error: describeError(error),
      data: { stdout, stderr, exit_code: error.code ?? null },
    }
  }
}

async function readFile(workspaceRoot, input) {
  const filePath = resolveWorkspacePath(workspaceRoot, input.path)
  const raw = await fs.readFile(filePath, 'utf8')
  const lines = raw.split('\n')
  const startLine = Math.max(1, input.start_line ?? 1)
  const endLine = Math.max(startLine, input.end_line ?? startLine + 199)
  return {
    path: path.relative(workspaceRoot, filePath),
    start_line: startLine,
    end_line: Math.min(endLine, lines.length),
    total_lines: lines.length,
    content: lines.slice(startLine - 1, endLine).join('\n'),
  }
}

async function writeFile(workspaceRoot, input) {
  const filePath = resolveWorkspacePath(workspaceRoot, input.path)
  let beforeContent = null
  try {
    beforeContent = await fs.readFile(filePath, 'utf8')
  } catch (error) {
    if (!error || error.code !== 'ENOENT') {
      throw error
    }
  }

  await fs.mkdir(path.dirname(filePath), { recursive: true })
  await fs.writeFile(filePath, input.content, 'utf8')
  return createFileChangeRecord(workspaceRoot, input.path, beforeContent, input.content)
}

async function editFile(workspaceRoot, input) {
  const filePath = resolveWorkspacePath(workspaceRoot, input.path)
  const original = await fs.readFile(filePath, 'utf8')
  const occurrences = countOccurrences(original, input.old_string)
  if (occurrences === 0) {
    throw new Error('old_string not found in file')
  }

  const updated =
    input.replace_all === true
      ? original.split(input.old_string).join(input.new_string)
      : original.replace(input.old_string, input.new_string)

  await fs.writeFile(filePath, updated, 'utf8')
  return {
    ...(await createFileChangeRecord(
      workspaceRoot,
      input.path,
      original,
      updated,
    )),
    replacements: input.replace_all === true ? occurrences : 1,
  }
}

async function applyPatch(workspaceRoot, input) {
  const operations = parseApplyPatch(input.patch)
  const files = []

  for (const operation of operations) {
    if (operation.type === 'add') {
      const filePath = resolveWorkspacePath(workspaceRoot, operation.path)
      if (await fileExists(filePath)) {
        throw new Error(`File already exists: ${operation.path}`)
      }
      const content = joinPatchLines(operation.lines)
      await fs.mkdir(path.dirname(filePath), { recursive: true })
      await fs.writeFile(filePath, content, 'utf8')
      files.push(
        await createFileChangeRecord(workspaceRoot, operation.path, null, content),
      )
      continue
    }

    if (operation.type === 'delete') {
      const filePath = resolveWorkspacePath(workspaceRoot, operation.path)
      const original = await fs.readFile(filePath, 'utf8')
      await fs.rm(filePath)
      files.push(
        await createFileChangeRecord(workspaceRoot, operation.path, original, null),
      )
      continue
    }

    const filePath = resolveWorkspacePath(workspaceRoot, operation.path)
    const original = await fs.readFile(filePath, 'utf8')
    const updated = applyUpdateHunks(original, operation.hunks, operation.path)
    const destinationPath = operation.moveTo
      ? resolveWorkspacePath(workspaceRoot, operation.moveTo)
      : filePath

    if (operation.moveTo) {
      await fs.mkdir(path.dirname(destinationPath), { recursive: true })
      await fs.writeFile(destinationPath, updated, 'utf8')
      if (destinationPath !== filePath) {
        await fs.rm(filePath)
      }
      files.push(
        await createFileChangeRecord(
          workspaceRoot,
          operation.moveTo,
          original,
          updated,
          { moved_from: operation.path },
        ),
      )
      continue
    }

    await fs.writeFile(filePath, updated, 'utf8')
    files.push(
      await createFileChangeRecord(workspaceRoot, operation.path, original, updated),
    )
  }

  return {
    applied: operations.length,
    files,
  }
}

async function delegateTask(context, input) {
  if (!context.delegateTask) {
    throw new Error('Subagent delegation is not available in this context')
  }
  return context.delegateTask(input)
}

async function listSkills(context) {
  if (!context.skillManager) {
    throw new Error('No skill manager configured')
  }
  return {
    skills: context.skillManager.listSkills(),
  }
}

async function loadSkill(context, input) {
  if (!context.skillManager) {
    throw new Error('No skill manager configured')
  }
  return context.skillManager.loadSkill(input.name)
}

async function listMcpResources(context, input) {
  if (!context.mcpManager) {
    throw new Error('No MCP manager configured')
  }
  return {
    resources: await context.mcpManager.listResources(input.server ?? null),
  }
}

async function readMcpResource(context, input) {
  if (!context.mcpManager) {
    throw new Error('No MCP manager configured')
  }
  return context.mcpManager.readResource(input.server, input.uri)
}

async function listMcpPrompts(context, input) {
  if (!context.mcpManager) {
    throw new Error('No MCP manager configured')
  }
  return {
    prompts: await context.mcpManager.listPrompts(input.server ?? null),
  }
}

async function getMcpPrompt(context, input) {
  if (!context.mcpManager) {
    throw new Error('No MCP manager configured')
  }
  return context.mcpManager.getPrompt(
    input.server,
    input.name,
    input.arguments ?? {},
  )
}

async function webSearch(input) {
  const query = input.query.trim()
  const maxResults = input.max_results ?? 5
  const url = new URL('https://duckduckgo.com/html/')
  url.searchParams.set('q', query)

  const response = await fetch(url, {
    headers: {
      'user-agent': 'nano-claude-code/0.1',
    },
  })

  if (!response.ok) {
    throw new Error(`Search failed with status ${response.status}`)
  }

  const html = await response.text()
  const results = []
  const regex =
    /<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi

  for (const match of html.matchAll(regex)) {
    if (results.length >= maxResults) {
      break
    }
    const rawHref = match[1]
    const title = collapseWhitespace(stripTags(match[2]))
    const href = normalizeDuckDuckGoUrl(rawHref)
    if (!href || !title) {
      continue
    }
    results.push({ title, url: href })
  }

  return { query, results }
}

async function webFetch(input) {
  const maxChars = input.max_chars ?? 20000
  const response = await fetch(input.url, {
    headers: {
      'user-agent': 'nano-claude-code/0.1',
    },
    redirect: 'follow',
  })

  if (!response.ok) {
    throw new Error(`Fetch failed with status ${response.status}`)
  }

  const contentType = response.headers.get('content-type') ?? ''
  const raw = await response.text()
  if (!contentType.includes('text/html')) {
    return {
      url: response.url,
      content_type: contentType,
      content: trimText(raw, maxChars),
    }
  }

  const titleMatch = raw.match(/<title[^>]*>([\s\S]*?)<\/title>/i)
  const title = titleMatch ? collapseWhitespace(stripTags(titleMatch[1])) : null
  const body = collapseWhitespace(
    stripTags(
      raw
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' '),
    ),
  )

  return {
    url: response.url,
    content_type: contentType,
    title,
    content: trimText(body, maxChars),
  }
}

function parseApplyPatch(patchText) {
  const lines = patchText.replace(/\r\n/g, '\n').split('\n')
  if (lines[0] !== '*** Begin Patch') {
    throw new Error('Patch must start with "*** Begin Patch"')
  }

  const operations = []
  let index = 1
  while (index < lines.length) {
    const line = lines[index]
    if (line === '*** End Patch') {
      return operations
    }
    if (!line) {
      index += 1
      continue
    }
    if (line.startsWith('*** Add File: ')) {
      const pathValue = line.slice('*** Add File: '.length).trim()
      index += 1
      const fileLines = []
      while (index < lines.length && !lines[index].startsWith('*** ')) {
        if (!lines[index].startsWith('+')) {
          throw new Error(`Invalid add-file line: ${lines[index]}`)
        }
        fileLines.push(lines[index].slice(1))
        index += 1
      }
      operations.push({ type: 'add', path: pathValue, lines: fileLines })
      continue
    }
    if (line.startsWith('*** Delete File: ')) {
      operations.push({
        type: 'delete',
        path: line.slice('*** Delete File: '.length).trim(),
      })
      index += 1
      continue
    }
    if (line.startsWith('*** Update File: ')) {
      const operation = {
        type: 'update',
        path: line.slice('*** Update File: '.length).trim(),
        moveTo: null,
        hunks: [],
      }
      index += 1
      if (lines[index]?.startsWith('*** Move to: ')) {
        operation.moveTo = lines[index].slice('*** Move to: '.length).trim()
        index += 1
      }

      let currentHunk = []
      while (index < lines.length && !lines[index].startsWith('*** ')) {
        const hunkLine = lines[index]
        if (hunkLine.startsWith('@@')) {
          if (currentHunk.length > 0) {
            operation.hunks.push(currentHunk)
            currentHunk = []
          }
          index += 1
          continue
        }
        const prefix = hunkLine[0]
        if (prefix !== ' ' && prefix !== '+' && prefix !== '-') {
          throw new Error(`Invalid update-file line: ${hunkLine}`)
        }
        currentHunk.push({
          type: prefix,
          text: hunkLine.slice(1),
        })
        index += 1
      }
      if (currentHunk.length > 0) {
        operation.hunks.push(currentHunk)
      }
      if (operation.hunks.length === 0) {
        throw new Error(`Update operation has no hunks for ${operation.path}`)
      }
      operations.push(operation)
      continue
    }
    throw new Error(`Unexpected patch line: ${line}`)
  }

  throw new Error('Patch must end with "*** End Patch"')
}

function applyUpdateHunks(original, hunks, filePath) {
  const lines = original.split('\n')
  let cursor = 0

  for (const hunk of hunks) {
    const before = hunk
      .filter(line => line.type === ' ' || line.type === '-')
      .map(line => line.text)
    const after = hunk
      .filter(line => line.type === ' ' || line.type === '+')
      .map(line => line.text)
    const startIndex = findPatchTarget(lines, before, cursor)
    if (startIndex === -1) {
      throw new Error(`Failed to apply patch hunk for ${filePath}`)
    }
    lines.splice(startIndex, before.length, ...after)
    cursor = startIndex + after.length
  }

  return lines.join('\n')
}

function findPatchTarget(lines, pattern, fromIndex) {
  if (pattern.length === 0) {
    return fromIndex
  }
  return (
    findPattern(lines, pattern, fromIndex) ??
    findPattern(lines, pattern, 0) ??
    -1
  )
}

function findPattern(lines, pattern, fromIndex) {
  const maxStart = lines.length - pattern.length
  for (let index = fromIndex; index <= maxStart; index += 1) {
    let matches = true
    for (let offset = 0; offset < pattern.length; offset += 1) {
      if (lines[index + offset] !== pattern[offset]) {
        matches = false
        break
      }
    }
    if (matches) {
      return index
    }
  }
  return null
}

function joinPatchLines(lines) {
  return lines.join('\n')
}

async function createFileChangeRecord(
  workspaceRoot,
  relativePath,
  beforeContent,
  afterContent,
  extra = {},
) {
  const diff = await createUnifiedDiff(relativePath, beforeContent, afterContent)
  return {
    path: relativePath,
    status:
      beforeContent === null
        ? 'created'
        : afterContent === null
          ? 'deleted'
          : 'modified',
    before_bytes: beforeContent === null ? 0 : Buffer.byteLength(beforeContent),
    after_bytes: afterContent === null ? 0 : Buffer.byteLength(afterContent),
    diff: trimText(diff, MAX_TOOL_TEXT),
    ...extra,
  }
}

async function createUnifiedDiff(relativePath, beforeContent, afterContent) {
  const tempDirectory = await fs.mkdtemp(
    path.join(os.tmpdir(), 'nano-claude-code-diff-'),
  )
  const beforePath = path.join(tempDirectory, 'a', relativePath)
  const afterPath = path.join(tempDirectory, 'b', relativePath)

  try {
    await fs.mkdir(path.dirname(beforePath), { recursive: true })
    await fs.mkdir(path.dirname(afterPath), { recursive: true })
    await fs.writeFile(beforePath, beforeContent ?? '', 'utf8')
    await fs.writeFile(afterPath, afterContent ?? '', 'utf8')

    try {
      const { stdout } = await execFileAsync(
        'git',
        ['diff', '--no-index', '--no-color', '--', beforePath, afterPath],
        {
          maxBuffer: 8 * 1024 * 1024,
        },
      )
      return normalizeDiffPaths(stdout, tempDirectory)
    } catch (error) {
      if (error.code === 1) {
        return normalizeDiffPaths(error.stdout ?? '', tempDirectory)
      }
      return buildFallbackDiff(relativePath, beforeContent, afterContent)
    }
  } finally {
    await fs.rm(tempDirectory, { recursive: true, force: true })
  }
}

function normalizeDiffPaths(diff, tempDirectory) {
  return diff
    .replaceAll(`${tempDirectory}${path.sep}`, '')
    .replace(/^diff --git aa\//gm, 'diff --git a/')
    .replace(/^diff --git .* bb\//gm, match =>
      match.replace(/ bb\//, ' b/'),
    )
    .replace(/^--- aa\//gm, '--- a/')
    .replace(/^\+\+\+ bb\//gm, '+++ b/')
    .trim()
}

function buildFallbackDiff(relativePath, beforeContent, afterContent) {
  return [
    `--- a/${relativePath}`,
    `+++ b/${relativePath}`,
    '@@',
    '- diff unavailable via git; showing content summary instead',
    `- before bytes: ${beforeContent === null ? 0 : Buffer.byteLength(beforeContent)}`,
    `+ after bytes: ${afterContent === null ? 0 : Buffer.byteLength(afterContent)}`,
  ].join('\n')
}

async function fileExists(filePath) {
  try {
    await fs.access(filePath)
    return true
  } catch {
    return false
  }
}

function countOccurrences(haystack, needle) {
  if (needle.length === 0) {
    return 0
  }
  let count = 0
  let index = 0
  while (true) {
    const next = haystack.indexOf(needle, index)
    if (next === -1) {
      return count
    }
    count += 1
    index = next + needle.length
  }
}

function stripTags(value) {
  return value.replace(/<[^>]+>/g, ' ')
}

function collapseWhitespace(value) {
  return value.replace(/\s+/g, ' ').trim()
}

function normalizeDuckDuckGoUrl(rawHref) {
  try {
    const url = new URL(rawHref, 'https://duckduckgo.com')
    const redirect = url.searchParams.get('uddg')
    return redirect ? decodeURIComponent(redirect) : url.toString()
  } catch {
    return null
  }
}

function trimText(value, maxLength = MAX_TOOL_TEXT) {
  if (value.length <= maxLength) {
    return value
  }
  return `${value.slice(0, maxLength)}\n...[truncated]`
}

function compactToolResult(result) {
  if (!result || typeof result !== 'object') {
    return result
  }

  if (!result.ok) {
    return {
      ok: false,
      error: trimText(String(result.error ?? 'Unknown tool error'), 2000),
      data: compactToolData(result.data),
    }
  }

  return {
    ok: true,
    data: compactToolData(result.data),
  }
}

function compactToolData(data) {
  if (data === null || data === undefined) {
    return data
  }

  if (typeof data === 'string') {
    return trimText(data, 12000)
  }

  if (Array.isArray(data)) {
    return data.slice(0, 50).map(item => compactToolData(item))
  }

  if (typeof data !== 'object') {
    return data
  }

  if (Array.isArray(data.entries) && typeof data.root === 'string') {
    const entries = data.entries.slice(0, 200).map(entry => ({
      path: entry.path,
      type: entry.type,
    }))
    return {
      root: data.root,
      entry_count: data.entries.length,
      truncated: data.truncated === true || data.entries.length > entries.length,
      entries,
      summary: summarizeFileEntries(entries, data.truncated === true),
    }
  }

  if (typeof data.content === 'string' && typeof data.path === 'string') {
    return {
      ...copyObjectExcept(data, ['content']),
      content: trimText(data.content, 12000),
    }
  }

  if (typeof data.matches === 'string') {
    return {
      ...copyObjectExcept(data, ['matches']),
      matches: trimText(data.matches, 8000),
    }
  }

  if (Array.isArray(data.results) && typeof data.query === 'string') {
    return {
      query: data.query,
      result_count: data.results.length,
      results: data.results.slice(0, 10).map(item => ({
        title: trimText(String(item.title ?? ''), 200),
        url: trimText(String(item.url ?? ''), 500),
      })),
    }
  }

  if (Array.isArray(data.skills)) {
    return {
      skills: data.skills.slice(0, 50).map(skill => ({
        name: skill.name,
        description: trimText(String(skill.description ?? ''), 300),
      })),
    }
  }

  if (Array.isArray(data.resources)) {
    return {
      resources: data.resources.slice(0, 50).map(item => compactToolData(item)),
      truncated: data.resources.length > 50,
    }
  }

  if (Array.isArray(data.prompts)) {
    return {
      prompts: data.prompts.slice(0, 50).map(item => compactToolData(item)),
      truncated: data.prompts.length > 50,
    }
  }

  if (Array.isArray(data.files)) {
    return {
      ...copyObjectExcept(data, ['files']),
      files: data.files.slice(0, 20).map(file => ({
        ...copyObjectExcept(file, ['diff']),
        diff: typeof file.diff === 'string' ? trimText(file.diff, 4000) : file.diff,
      })),
      truncated: data.files.length > 20 || data.truncated === true,
    }
  }

  return compactObject(data)
}

function compactObject(value) {
  const output = {}
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'string') {
      output[key] = trimText(entry, 4000)
      continue
    }
    if (Array.isArray(entry)) {
      output[key] = entry.slice(0, 50).map(item => compactToolData(item))
      if (entry.length > 50) {
        output[`${key}_truncated`] = true
      }
      continue
    }
    if (entry && typeof entry === 'object') {
      output[key] = compactToolData(entry)
      continue
    }
    output[key] = entry
  }
  return output
}

function copyObjectExcept(value, excludedKeys) {
  const output = {}
  for (const [key, entry] of Object.entries(value)) {
    if (!excludedKeys.includes(key)) {
      output[key] = entry
    }
  }
  return output
}

function summarizeFileEntries(entries, truncated) {
  const preview = entries
    .slice(0, 40)
    .map(entry => `${entry.type === 'directory' ? '[dir]' : '[file]'} ${entry.path}`)
    .join('\n')
  return truncated ? `${preview}\n...[truncated]` : preview
}

function describeError(error) {
  if (!(error instanceof Error)) {
    return String(error)
  }
  const details = [error.message]
  if (error.cause instanceof Error && error.cause.message) {
    details.push(`cause: ${error.cause.message}`)
  }
  return details.join(' | ')
}

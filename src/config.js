import fs from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { randomUUID } from 'node:crypto'

const DEFAULT_MODEL =
  process.env.NANO_CLAUDE_CODE_MODEL ??
  process.env.NANOCLAUDECODE_MODEL ??
  process.env.ANTHROPIC_MODEL ??
  'claude-sonnet-4-6'

export async function loadDotEnvForArgv(argv) {
  const workspaceRoot = resolveWorkspaceRootFromArgv(argv)
  const envPath = path.join(workspaceRoot, '.env')

  let raw
  try {
    raw = await fs.readFile(envPath, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return
    }
    throw error
  }

  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) {
      continue
    }
    const separatorIndex = trimmed.indexOf('=')
    if (separatorIndex === -1) {
      continue
    }
    const key = trimmed.slice(0, separatorIndex).trim()
    if (!key || process.env[key] !== undefined) {
      continue
    }
    const rawValue = trimmed.slice(separatorIndex + 1).trim()
    process.env[key] = unquoteEnvValue(rawValue)
  }
}

export function parseCliArgs(argv) {
  const options = {
    workspaceRoot: process.cwd(),
    model: DEFAULT_MODEL,
    maxTurns: 12,
    maxSubagentDepth: 1,
    approvalMode: null,
    mcpConfigPath: null,
    skillDirs: [],
    sessionId: randomUUID(),
    resumeSessionId: null,
    prompt: null,
  }

  const rest = [...argv]
  while (rest.length > 0) {
    const token = rest[0]
    if (!token.startsWith('--')) {
      break
    }
    rest.shift()

    if (token === '--workspace') {
      options.workspaceRoot = path.resolve(takeValue(token, rest))
      continue
    }
    if (token === '--model') {
      options.model = takeValue(token, rest)
      continue
    }
    if (token === '--max-turns') {
      options.maxTurns = Number.parseInt(takeValue(token, rest), 10)
      continue
    }
    if (token === '--max-subagent-depth') {
      options.maxSubagentDepth = Number.parseInt(takeValue(token, rest), 10)
      continue
    }
    if (token === '--approval-mode') {
      const value = takeValue(token, rest)
      if (value !== 'ask' && value !== 'auto') {
        throw new Error('--approval-mode must be ask or auto')
      }
      options.approvalMode = value
      continue
    }
    if (token === '--mcp-config') {
      options.mcpConfigPath = path.resolve(takeValue(token, rest))
      continue
    }
    if (token === '--skills-dir') {
      options.skillDirs.push(takeValue(token, rest))
      continue
    }
    if (token === '--session') {
      options.sessionId = takeValue(token, rest)
      continue
    }
    if (token === '--resume') {
      options.resumeSessionId = takeValue(token, rest)
      options.sessionId = options.resumeSessionId
      continue
    }
    throw new Error(`Unknown flag: ${token}`)
  }

  if (!Number.isFinite(options.maxTurns) || options.maxTurns < 1) {
    throw new Error('--max-turns must be a positive integer')
  }
  if (!Number.isFinite(options.maxSubagentDepth) || options.maxSubagentDepth < 0) {
    throw new Error('--max-subagent-depth must be a non-negative integer')
  }

  if (rest.length > 0) {
    options.prompt = rest.join(' ').trim()
  }

  if (!options.approvalMode) {
    options.approvalMode =
      options.prompt || !process.stdin.isTTY ? 'auto' : 'ask'
  }

  if (!process.env.ANTHROPIC_API_KEY) {
    throw new Error('ANTHROPIC_API_KEY is required')
  }

  return options
}

function takeValue(flag, rest) {
  const value = rest.shift()
  if (!value) {
    throw new Error(`${flag} requires a value`)
  }
  return value
}

function resolveWorkspaceRootFromArgv(argv) {
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--workspace' && argv[index + 1]) {
      return path.resolve(argv[index + 1])
    }
  }
  return process.cwd()
}

function unquoteEnvValue(value) {
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1)
  }
  return value
}

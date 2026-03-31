import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const INSTRUCTION_PROMPT =
  'Project instructions are shown below. These override the generic nano-claude-code defaults when they conflict.'

const TEXT_FILE_EXTENSIONS = new Set([
  '.md',
  '.txt',
  '.text',
  '.json',
  '.yaml',
  '.yml',
  '.toml',
  '.xml',
  '.csv',
  '.js',
  '.ts',
  '.tsx',
  '.jsx',
  '.mjs',
  '.cjs',
  '.py',
  '.rb',
  '.go',
  '.rs',
  '.java',
  '.c',
  '.cc',
  '.cpp',
  '.h',
  '.hpp',
  '.sh',
  '.bash',
  '.zsh',
])

export async function loadNanoInstructions(workspaceRoot, prompt = '') {
  const entries = []
  const processedPaths = new Set()
  const targetPaths = await extractPromptPaths(workspaceRoot, prompt)

  for (const candidate of await getInstructionCandidates(workspaceRoot)) {
    entries.push(
      ...(await loadInstructionFile(
        candidate,
        workspaceRoot,
        processedPaths,
        targetPaths,
      )),
    )
  }

  if (entries.length === 0) {
    return null
  }

  return [
    INSTRUCTION_PROMPT,
    ...entries.map(entry => [`[${entry.path}]`, entry.content].join('\n')),
  ].join('\n\n')
}

export async function scaffoldNanoInstructions(workspaceRoot) {
  const nanoPath = path.join(workspaceRoot, 'NANO.md')
  const rulesDir = path.join(workspaceRoot, '.nano', 'rules')
  const created = []
  const existing = []

  if (await pathExists(nanoPath)) {
    existing.push('NANO.md')
  } else {
    await fs.writeFile(nanoPath, createNanoTemplate(), 'utf8')
    created.push('NANO.md')
  }

  if (await pathExists(rulesDir)) {
    existing.push('.nano/rules/')
  } else {
    await fs.mkdir(rulesDir, { recursive: true })
    created.push('.nano/rules/')
  }

  return {
    created,
    existing,
    summary: buildScaffoldSummary(created, existing),
  }
}

async function getInstructionCandidates(workspaceRoot) {
  const candidates = [
    {
      path: path.join(workspaceRoot, 'NANO.md'),
      scoped: false,
    },
    {
      path: path.join(workspaceRoot, 'nano.md'),
      scoped: false,
    },
    {
      path: path.join(workspaceRoot, '.nano', 'NANO.md'),
      scoped: false,
    },
    {
      path: path.join(workspaceRoot, '.nano', 'nano.md'),
      scoped: false,
    },
    ...(
      await listMarkdownFiles(path.join(workspaceRoot, '.nano', 'rules'))
    ).map(filePath => ({
      path: filePath,
      scoped: true,
    })),
    {
      path: path.join(workspaceRoot, 'NANO.local.md'),
      scoped: false,
    },
    {
      path: path.join(workspaceRoot, 'nano.local.md'),
      scoped: false,
    },
  ]

  const unique = new Set()
  const result = []
  for (const candidate of candidates) {
    const normalized = path.resolve(candidate.path)
    if (!unique.has(normalized)) {
      unique.add(normalized)
      result.push({ ...candidate, path: normalized })
    }
  }
  return result
}

async function listMarkdownFiles(root) {
  const results = []

  async function walk(current) {
    let entries
    try {
      entries = await fs.readdir(current, { withFileTypes: true })
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        return
      }
      throw error
    }

    entries.sort((left, right) => left.name.localeCompare(right.name))

    for (const entry of entries) {
      const absolute = path.join(current, entry.name)
      if (entry.isDirectory()) {
        await walk(absolute)
        continue
      }
      if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
        results.push(absolute)
      }
    }
  }

  await walk(root)
  return results
}

async function loadInstructionFile(
  candidate,
  workspaceRoot,
  processedPaths,
  targetPaths,
) {
  const absolutePath = path.resolve(candidate.path)
  if (processedPaths.has(absolutePath)) {
    return []
  }

  let raw
  try {
    raw = await fs.readFile(absolutePath, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return []
    }
    throw error
  }

  processedPaths.add(absolutePath)

  const parsed = candidate.scoped ? parseFrontmatter(raw) : { body: raw, paths: [] }
  if (candidate.scoped && !ruleApplies(parsed.paths, targetPaths)) {
    return []
  }

  const includedEntries = []
  for (const includePath of extractIncludePaths(parsed.body)) {
    const resolvedIncludePath = resolveIncludePath(includePath, absolutePath)
    if (!resolvedIncludePath || !isTextInstructionFile(resolvedIncludePath)) {
      continue
    }
    includedEntries.push(
      ...(await loadInstructionFile(
        { path: resolvedIncludePath, scoped: false },
        workspaceRoot,
        processedPaths,
        targetPaths,
      )),
    )
  }

  const content = parsed.body.trim()
  if (!content) {
    return includedEntries
  }

  return includedEntries.concat({
    path: formatDisplayPath(workspaceRoot, absolutePath),
    content,
  })
}

async function extractPromptPaths(workspaceRoot, prompt) {
  const tokens = prompt.match(/[A-Za-z0-9_./-]+/g) ?? []
  const targets = new Set()

  for (const token of tokens) {
    if (!looksLikePath(token)) {
      continue
    }

    const resolved = path.resolve(workspaceRoot, token)
    if (!isInsideWorkspace(workspaceRoot, resolved)) {
      continue
    }

    let stats
    try {
      stats = await fs.stat(resolved)
    } catch {
      continue
    }

    const relative = toPosix(path.relative(workspaceRoot, resolved))
    if (!relative || relative === '.') {
      continue
    }

    targets.add(relative)
    if (stats.isFile()) {
      let current = path.posix.dirname(relative)
      while (current && current !== '.') {
        targets.add(current)
        current = path.posix.dirname(current)
      }
    }
  }

  return [...targets]
}

function parseFrontmatter(raw) {
  const normalized = raw.replace(/\r\n/g, '\n')
  if (!normalized.startsWith('---\n')) {
    return {
      body: raw,
      paths: [],
    }
  }

  const lines = normalized.split('\n')
  let endIndex = -1
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index] === '---') {
      endIndex = index
      break
    }
  }

  if (endIndex === -1) {
    return {
      body: raw,
      paths: [],
    }
  }

  const frontmatterLines = lines.slice(1, endIndex)
  const body = lines.slice(endIndex + 1).join('\n')

  return {
    body,
    paths: parsePathsFrontmatter(frontmatterLines),
  }
}

function parsePathsFrontmatter(lines) {
  const paths = []

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    const trimmed = line.trim()
    if (!trimmed.startsWith('paths:')) {
      continue
    }

    const inlineValue = trimmed.slice('paths:'.length).trim()
    if (inlineValue) {
      for (const value of parseInlinePaths(inlineValue)) {
        paths.push(value)
      }
      continue
    }

    for (let childIndex = index + 1; childIndex < lines.length; childIndex += 1) {
      const child = lines[childIndex]
      const childTrimmed = child.trim()
      if (!childTrimmed) {
        continue
      }
      if (!/^\s*- /.test(child)) {
        break
      }
      paths.push(stripQuotes(childTrimmed.slice(2).trim()))
      index = childIndex
    }
  }

  return paths.filter(Boolean).map(normalizePattern)
}

function parseInlinePaths(value) {
  const trimmed = value.trim()
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return trimmed
      .slice(1, -1)
      .split(',')
      .map(part => stripQuotes(part.trim()))
      .filter(Boolean)
  }
  return [stripQuotes(trimmed)]
}

function stripQuotes(value) {
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1)
  }
  return value
}

function ruleApplies(patterns, targetPaths) {
  if (!patterns || patterns.length === 0) {
    return true
  }
  if (!targetPaths || targetPaths.length === 0) {
    return false
  }
  return patterns.some(pattern =>
    targetPaths.some(targetPath => matchGlob(pattern, targetPath)),
  )
}

function matchGlob(pattern, targetPath) {
  const regex = globToRegExp(pattern)
  return regex.test(targetPath)
}

function globToRegExp(pattern) {
  let expression = '^'

  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index]
    const nextCharacter = pattern[index + 1]
    const thirdCharacter = pattern[index + 2]

    if (character === '*') {
      if (nextCharacter === '*') {
        if (thirdCharacter === '/') {
          expression += '(?:.*/)?'
          index += 2
        } else {
          expression += '.*'
          index += 1
        }
      } else {
        expression += '[^/]*'
      }
      continue
    }

    if (character === '?') {
      expression += '[^/]'
      continue
    }

    expression += escapeRegExp(character)
  }

  expression += '$'
  return new RegExp(expression)
}

function extractIncludePaths(raw) {
  const includePaths = []
  let inCodeBlock = false

  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.startsWith('```')) {
      inCodeBlock = !inCodeBlock
      continue
    }
    if (inCodeBlock || !trimmed.startsWith('@') || trimmed.includes(' ')) {
      continue
    }
    includePaths.push(trimmed.slice(1))
  }

  return includePaths
}

function resolveIncludePath(includePath, parentPath) {
  if (!includePath) {
    return null
  }

  if (includePath.startsWith('~/')) {
    return path.join(os.homedir(), includePath.slice(2))
  }

  if (path.isAbsolute(includePath)) {
    return includePath
  }

  return path.resolve(path.dirname(parentPath), includePath)
}

function isTextInstructionFile(filePath) {
  return TEXT_FILE_EXTENSIONS.has(path.extname(filePath).toLowerCase())
}

function looksLikePath(token) {
  return (
    token.includes('/') ||
    token.startsWith('.') ||
    /\.[A-Za-z0-9]{1,12}$/.test(token)
  )
}

function isInsideWorkspace(workspaceRoot, resolvedPath) {
  const root = path.resolve(workspaceRoot)
  const absolute = path.resolve(resolvedPath)
  return absolute === root || absolute.startsWith(`${root}${path.sep}`)
}

function formatDisplayPath(workspaceRoot, absolutePath) {
  if (isInsideWorkspace(workspaceRoot, absolutePath)) {
    return toPosix(path.relative(workspaceRoot, absolutePath))
  }
  return absolutePath
}

function normalizePattern(pattern) {
  return toPosix(pattern.replace(/^\.\//, ''))
}

function toPosix(value) {
  return value.split(path.sep).join('/')
}

function escapeRegExp(value) {
  return value.replace(/[|\\{}()[\]^$+?.]/g, '\\$&')
}

async function pathExists(targetPath) {
  try {
    await fs.access(targetPath)
    return true
  } catch {
    return false
  }
}

function createNanoTemplate() {
  return [
    '# NANO.md',
    '',
    'Project instructions for nano-claude-code.',
    '',
    '## Defaults',
    '',
    '- Read relevant files before editing.',
    '- Keep changes small and direct.',
    '- Run focused checks after code changes.',
    '',
    '## Style',
    '',
    '- Keep responses concise.',
    '- Prefer explicit reasoning over vague guesses.',
    '',
    '## Notes',
    '',
    '- Add repo-specific instructions here.',
    '',
    '## Path-Scoped Rules',
    '',
    'Put path-scoped rules in `.nano/rules/*.md` with frontmatter like:',
    '',
    '```md',
    '---',
    'paths:',
    '  - "src/**/*.js"',
    '  - "tests/**"',
    '---',
    '',
    'Use vitest for this part of the repo.',
    '```',
  ].join('\n')
}

function buildScaffoldSummary(created, existing) {
  const lines = []
  if (created.length > 0) {
    lines.push(`Created: ${created.join(', ')}`)
  }
  if (existing.length > 0) {
    lines.push(`Already present: ${existing.join(', ')}`)
  }
  lines.push('Edit NANO.md to add project-wide instructions.')
  lines.push('Add path-scoped rules in .nano/rules/*.md.')
  return lines.join('\n')
}

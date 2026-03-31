import fs from 'node:fs/promises'
import path from 'node:path'

export async function openTranscript(workspaceRoot, sessionId) {
  const directory = path.join(workspaceRoot, '.nano-claude-code', 'sessions')
  await fs.mkdir(directory, { recursive: true })
  const filePath = path.join(directory, `${sessionId}.jsonl`)

  return {
    filePath,
    async appendMessage(message) {
      await fs.appendFile(
        filePath,
        `${JSON.stringify({ type: 'message', message })}\n`,
        'utf8',
      )
    },
  }
}

export async function loadMessages(workspaceRoot, sessionId) {
  const primaryPath = path.join(
    workspaceRoot,
    '.nano-claude-code',
    'sessions',
    `${sessionId}.jsonl`,
  )
  const legacyPath = path.join(
    workspaceRoot,
    '.nanoclaudecode',
    'sessions',
    `${sessionId}.jsonl`,
  )

  const filePath = await findFirstExistingPath(primaryPath, legacyPath)
  if (!filePath) {
    return []
  }

  let raw
  try {
    raw = await fs.readFile(filePath, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return []
    }
    throw error
  }

  return raw
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line))
    .filter(entry => entry.type === 'message')
    .map(entry => entry.message)
}

async function findFirstExistingPath(...paths) {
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

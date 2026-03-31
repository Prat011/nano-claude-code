import fs from 'node:fs/promises'
import path from 'node:path'

const MAX_SKILL_CONTENT = 20000

export async function loadSkillCatalog(workspaceRoot, explicitDirs = []) {
  const directories = uniquePaths([
    path.join(workspaceRoot, 'skills'),
    path.join(workspaceRoot, '.nano-claude-code', 'skills'),
    path.join(workspaceRoot, '.nanoclaudecode', 'skills'),
    ...explicitDirs.map(dir => path.resolve(workspaceRoot, dir)),
  ])

  const skills = new Map()
  for (const directory of directories) {
    for (const filePath of await discoverSkillFiles(directory)) {
      const parsed = await parseSkillFile(filePath)
      skills.set(normalizeSkillName(parsed.name), parsed)
    }
  }

  return new SkillManager({
    workspaceRoot,
    skills: [...skills.values()],
    directories,
  })
}

export class SkillManager {
  constructor({ workspaceRoot, skills, directories }) {
    this.workspaceRoot = workspaceRoot
    this.skills = skills
    this.directories = directories
    this.skillsByName = new Map(
      skills.map(skill => [normalizeSkillName(skill.name), skill]),
    )
  }

  getSummary() {
    return {
      count: this.skills.length,
      names: this.skills.map(skill => skill.name),
    }
  }

  listSkills() {
    return this.skills.map(skill => ({
      name: skill.name,
      description: skill.description,
      path: skill.path,
    }))
  }

  loadSkill(name) {
    const skill = this.skillsByName.get(normalizeSkillName(name))
    if (!skill) {
      throw new Error(`Unknown skill: ${name}`)
    }
    return {
      name: skill.name,
      description: skill.description,
      path: skill.path,
      content: trimText(skill.content, MAX_SKILL_CONTENT),
    }
  }

  matchPrompt(prompt) {
    const text = prompt.toLowerCase()
    const matches = []
    for (const skill of this.skills) {
      const normalized = normalizeSkillName(skill.name)
      if (
        text.includes(`$${normalized}`) ||
        containsWord(text, normalized) ||
        containsWord(text, skill.name.toLowerCase())
      ) {
        matches.push(skill)
      }
    }
    return matches.slice(0, 4)
  }
}

async function discoverSkillFiles(directory) {
  let entries
  try {
    entries = await fs.readdir(directory, { withFileTypes: true })
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return []
    }
    throw error
  }

  const files = []
  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name)
    if (entry.isFile() && entry.name === 'SKILL.md') {
      files.push(fullPath)
      continue
    }
    if (entry.isDirectory()) {
      const nestedPath = path.join(fullPath, 'SKILL.md')
      try {
        const stats = await fs.stat(nestedPath)
        if (stats.isFile()) {
          files.push(nestedPath)
        }
      } catch (error) {
        if (!error || error.code !== 'ENOENT') {
          throw error
        }
      }
    }
  }
  return files
}

async function parseSkillFile(filePath) {
  const content = await fs.readFile(filePath, 'utf8')
  const lines = content.split('\n')
  const titleLine = lines.find(line => line.trim().startsWith('# '))
  const name =
    titleLine?.replace(/^#\s+/, '').trim() ?? path.basename(path.dirname(filePath))
  const description =
    lines
      .map(line => line.trim())
      .find(line => line && !line.startsWith('#') && !line.startsWith('```')) ??
    'No description provided.'

  return {
    name,
    description,
    path: filePath,
    content,
  }
}

function uniquePaths(values) {
  return [...new Set(values.map(value => path.resolve(value)))]
}

function normalizeSkillName(value) {
  return value.trim().toLowerCase().replace(/\s+/g, '-')
}

function containsWord(text, value) {
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(^|[^a-z0-9_-])${escaped}([^a-z0-9_-]|$)`, 'i').test(text)
}

function trimText(value, maxLength) {
  if (value.length <= maxLength) {
    return value
  }
  return `${value.slice(0, maxLength)}\n...[truncated]`
}

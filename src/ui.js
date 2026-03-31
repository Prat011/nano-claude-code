import process from 'node:process'
import readline from 'node:readline/promises'
import { stdin as input, stdout as output } from 'node:process'

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  black: '\x1b[30m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
  white: '\x1b[37m',
  bgRed: '\x1b[41m',
  bgGreen: '\x1b[42m',
  bgYellow: '\x1b[43m',
  bgBlue: '\x1b[44m',
  bgMagenta: '\x1b[45m',
  bgCyan: '\x1b[46m',
}

const SPINNER_FRAMES = ['|', '/', '-', '\\']

export class SimpleTerminalUI {
  constructor({ interactive = true } = {}) {
    this.interactive = interactive
    this.readline = interactive
      ? readline.createInterface({ input, output })
      : null
    this.interrupted = false
    this.loadingInterval = null
    this.loadingFrame = 0
    this.loadingLabel = ''
    this.loadingDepth = 0
    this.loadingWidth = 0

    this.readline?.on('SIGINT', () => {
      this.interrupted = true
      this.stopLoading()
      process.stdout.write('\n')
      this.readline?.close()
    })
  }

  renderBanner({
    sessionId,
    workspaceRoot,
    model,
    approvalMode,
    mcpSummary,
    skillSummary,
  }) {
    const lines = [
      `session   ${sessionId}`,
      `workspace ${workspaceRoot}`,
      `model     ${model}`,
      `approval  ${approvalMode}`,
    ]
    if (mcpSummary) {
      lines.push(`mcp       ${mcpSummary.servers} server(s), ${mcpSummary.tools} tool(s)`)
    }
    if (skillSummary) {
      lines.push(`skills    ${skillSummary.count} loaded`)
    }
    this.writePanel('nano-claude-code', lines, 'cyan')
    this.writeLine('')
  }

  async readPrompt() {
    if (!this.readline) {
      throw new Error('Interactive prompt requested without a terminal UI')
    }
    return this.readline.question(
      `${color('nano', 'bold')} ${color('>', 'cyan')} `,
    )
  }

  async confirm({ title, preview, depth = 0 }) {
    if (!this.readline) {
      return false
    }
    const scope = scopeLabel(depth)
    this.writeLine(`${scope}${badge('permission', 'yellow')} ${title}`)
    if (preview) {
      this.writeWrappedBlock(trimPreview(preview), {
        indent: 2,
        tone: 'dim',
      })
    }
    const answer = (
      await this.readline.question(`${badge('allow?', 'yellow')} [y/N] `)
    ).trim()
    this.writeLine('')
    return answer === 'y' || answer === 'Y' || answer.toLowerCase() === 'yes'
  }

  renderUser(text) {
    if (this.interactive) {
      this.writeLine('')
      return
    }
    this.writeSection('user', text, { tone: 'blue' })
  }

  renderAssistant(text, depth = 0) {
    if (!text) {
      return
    }
    this.writeSection(sectionTitle('assistant', depth), text, {
      tone: 'green',
    })
  }

  renderError(text, depth = 0) {
    if (!text) {
      return
    }
    this.writeSection(sectionTitle('error', depth), text, {
      tone: 'red',
    })
  }

  renderToolStart(name, summary, depth = 0) {
    const scope = scopeLabel(depth)
    this.writeLine(`${scope}${badge('tool', 'magenta')} ${name}`)
    if (summary) {
      this.writeWrappedBlock(trimPreview(summary), {
        indent: 2,
        tone: 'dim',
      })
    }
  }

  renderToolResult(name, result, depth = 0) {
    const scope = scopeLabel(depth)
    if (!result.ok) {
      this.writeLine(`${scope}${badge('tool error', 'red')} ${name}`)
      this.writeWrappedBlock(result.error, { indent: 2, tone: 'red' })
      this.writeLine('')
      return
    }

    this.writeLine(`${scope}${badge('tool ok', 'green')} ${name}`)
    const highlights = extractHighlights(result.data)
    for (const highlight of highlights) {
      this.writeWrappedBlock(highlight, { indent: 2 })
    }
    this.writeLine('')
  }

  renderSubagentStart(task, depth) {
    const scope = scopeLabel(depth)
    this.writeLine(`${scope}${badge('subagent', 'cyan')} ${task}`)
  }

  renderSubagentEnd(summary, depth) {
    const scope = scopeLabel(depth)
    this.writeLine(`${scope}${badge('subagent done', 'cyan')}`)
    this.writeWrappedBlock(summary, { indent: 2 })
    this.writeLine('')
  }

  renderHelp() {
    this.writePanel(
      'Commands',
      [
        '/help    show available commands',
        '/init    create NANO.md and .nano/rules/',
        '/status  show session details',
        '/skills  list loaded skills',
        '/clear   clear the screen',
        '/exit    quit',
        '',
        'Any other input is sent to the agent.',
      ],
      'blue',
    )
    this.writeLine('')
  }

  renderSkillList(skills) {
    if (skills.length === 0) {
      this.writeSection('skills', 'No skills loaded.', { tone: 'cyan' })
      return
    }

    const lines = skills.map(
      skill => `${skill.name}  ${skill.description || 'No description.'}`,
    )
    this.writePanel('Skills', lines, 'cyan')
    this.writeLine('')
  }

  clearScreen() {
    if (!process.stdout.isTTY) {
      return
    }
    this.stopLoading()
    process.stdout.write('\x1b[2J\x1b[H')
  }

  close() {
    this.stopLoading()
    this.readline?.close()
  }

  consumeInterrupt() {
    const interrupted = this.interrupted
    this.interrupted = false
    return interrupted
  }

  startLoading(label, depth = 0) {
    if (!process.stdout.isTTY) {
      return
    }
    this.loadingLabel = label
    this.loadingDepth = depth
    this.loadingFrame = 0

    if (this.loadingInterval) {
      this.renderLoadingFrame()
      return
    }

    this.renderLoadingFrame()
    this.loadingInterval = setInterval(() => {
      this.renderLoadingFrame()
    }, 100)
  }

  stopLoading() {
    if (this.loadingInterval) {
      clearInterval(this.loadingInterval)
      this.loadingInterval = null
    }
    if (!process.stdout.isTTY || this.loadingWidth === 0) {
      return
    }
    process.stdout.write('\r\x1b[2K')
    this.loadingWidth = 0
    this.loadingLabel = ''
    this.loadingDepth = 0
  }

  writeSection(title, text, { tone = 'white' } = {}) {
    this.writeLine(`${badge(title, tone)}`)
    this.writeWrappedBlock(text, { indent: 2 })
    this.writeLine('')
  }

  writePanel(title, lines, tone = 'cyan') {
    const width = Math.min(getTerminalWidth(), 104)
    const innerWidth = Math.max(24, width - 4)
    const border = color(`+${'-'.repeat(innerWidth + 2)}+`, 'dim')

    this.writeLine(border)
    this.writeLine(
      `${color('|', 'dim')} ${pad(title.toUpperCase(), innerWidth)} ${color('|', 'dim')}`,
    )
    this.writeLine(border)

    for (const row of lines) {
      if (row === '') {
        this.writeLine(
          `${color('|', 'dim')} ${' '.repeat(innerWidth)} ${color('|', 'dim')}`,
        )
        continue
      }
      for (const wrapped of wrapText(row, innerWidth)) {
        this.writeLine(
          `${color('|', 'dim')} ${pad(wrapped, innerWidth)} ${color('|', 'dim')}`,
        )
      }
    }

    this.writeLine(color(`+${'-'.repeat(innerWidth + 2)}+`, tone))
  }

  writeLine(text) {
    this.stopLoading()
    process.stdout.write(`${text}\n`)
  }

  writeWrappedBlock(text, { indent = 2, tone = null } = {}) {
    const prefix = ' '.repeat(indent)
    const width = Math.max(24, getTerminalWidth() - indent)
    const lines = preserveBlocks(text, width)
    for (const line of lines) {
      this.writeLine(`${prefix}${tone ? color(line, tone) : line}`)
    }
  }

  renderLoadingFrame() {
    const frame = SPINNER_FRAMES[this.loadingFrame % SPINNER_FRAMES.length]
    const scope = scopeLabel(this.loadingDepth)
    const line = `${scope}${badge('working', 'cyan')} ${frame} ${this.loadingLabel}`
    const width = visibleLength(line)
    const padding = ' '.repeat(Math.max(0, this.loadingWidth - width))
    process.stdout.write(`\r${line}${padding}`)
    this.loadingWidth = width
    this.loadingFrame += 1
  }
}

function extractHighlights(data) {
  const highlights = []
  if (!data || typeof data !== 'object') {
    return highlights
  }
  if (typeof data.diff === 'string' && data.diff.trim()) {
    highlights.push(data.diff)
  }
  if (Array.isArray(data.files)) {
    for (const file of data.files) {
      if (typeof file.diff === 'string' && file.diff.trim()) {
        highlights.push(file.diff)
      }
    }
  }
  if (typeof data.summary === 'string' && data.summary.trim()) {
    highlights.push(data.summary)
  }
  return highlights.slice(0, 3)
}

function sectionTitle(base, depth) {
  return depth > 0 ? `agent ${depth} ${base}` : base
}

function scopeLabel(depth) {
  return depth > 0 ? `${color(`[agent ${depth}]`, 'dim')} ` : ''
}

function trimPreview(text) {
  return text.length > 800 ? `${text.slice(0, 800)}\n...[truncated]` : text
}

function badge(text, tone) {
  const styles = {
    red: `${ANSI.bgRed}${ANSI.white}${ANSI.bold}`,
    green: `${ANSI.bgGreen}${ANSI.black}${ANSI.bold}`,
    yellow: `${ANSI.bgYellow}${ANSI.black}${ANSI.bold}`,
    blue: `${ANSI.bgBlue}${ANSI.white}${ANSI.bold}`,
    magenta: `${ANSI.bgMagenta}${ANSI.white}${ANSI.bold}`,
    cyan: `${ANSI.bgCyan}${ANSI.black}${ANSI.bold}`,
    white: `${ANSI.bold}${ANSI.white}`,
  }
  return `${styles[tone] ?? styles.white} ${text.toUpperCase()} ${ANSI.reset}`
}

function preserveBlocks(text, width) {
  const output = []
  let inCodeBlock = false

  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.startsWith('```')) {
      inCodeBlock = !inCodeBlock
      output.push(line)
      continue
    }
    if (
      inCodeBlock ||
      trimmed === '' ||
      line.startsWith('    ') ||
      line.startsWith('\t')
    ) {
      output.push(line)
      continue
    }
    output.push(...wrapText(line, width))
  }

  return output
}

function wrapText(text, width) {
  if (visibleLength(text) <= width) {
    return [text]
  }

  const match = text.match(/^(\s*(?:[-*] |\d+\. )?)/)
  const prefix = match ? match[1] : ''
  const hanging = ' '.repeat(prefix.length)
  const words = text.slice(prefix.length).split(/\s+/).filter(Boolean)

  if (words.length === 0) {
    return [text]
  }

  const lines = []
  let current = prefix
  for (const word of words) {
    const spacer = current.trim() === '' || current === prefix ? '' : ' '
    const next = `${current}${spacer}${word}`
    if (visibleLength(next) <= width) {
      current = next
      continue
    }
    lines.push(current.trimEnd())
    current = `${hanging}${word}`
  }

  lines.push(current.trimEnd())
  return lines
}

function pad(text, width) {
  const length = visibleLength(text)
  if (length >= width) {
    return text
  }
  return `${text}${' '.repeat(width - length)}`
}

function visibleLength(text) {
  return text.replace(/\x1b\[[0-9;]*m/g, '').length
}

function getTerminalWidth() {
  return Math.max(72, Math.min(process.stdout.columns || 96, 120))
}

function color(text, tone) {
  return `${ANSI[tone] ?? ''}${text}${ANSI.reset}`
}

import process from 'node:process'
import { randomUUID } from 'node:crypto'
import { createAnthropicMessage } from './anthropic.js'
import { loadNanoInstructions } from './nano.js'
import {
  TOOL_DEFINITIONS,
  executeTool,
  formatToolResult,
  summarizeToolRequest,
  toolRequiresApproval,
} from './tools.js'
import { openTranscript } from './transcript.js'

export class NanoClaudeCodeAgent {
  constructor({
    apiKey,
    model,
    workspaceRoot,
    transcript,
    sessionId,
    ui,
    approvalMode = 'ask',
    maxSubagentDepth = 1,
    mcpManager = null,
    skillManager = null,
    depth = 0,
    initialMessages = [],
  }) {
    this.apiKey = apiKey
    this.model = model
    this.workspaceRoot = workspaceRoot
    this.transcript = transcript
    this.sessionId = sessionId
    this.ui = ui
    this.approvalMode = approvalMode
    this.maxSubagentDepth = maxSubagentDepth
    this.mcpManager = mcpManager
    this.skillManager = skillManager
    this.depth = depth
    this.messages = [...initialMessages]
  }

  async runTurn(prompt, maxTurns) {
    const matchedSkills = this.skillManager?.matchPrompt(prompt) ?? []
    const nanoInstructions = await loadNanoInstructions(this.workspaceRoot, prompt)
    const userMessage = {
      role: 'user',
      content: [{ type: 'text', text: prompt }],
    }
    await this.pushMessage(userMessage)

    let finalText = ''
    for (let round = 0; round < maxTurns; round += 1) {
      this.ui?.startLoading(
        round === 0 ? 'thinking' : 'continuing',
        this.depth,
      )
      let response
      try {
        response = await createAnthropicMessage({
          apiKey: this.apiKey,
          model: this.model,
          system: buildSystemPrompt(
            this.workspaceRoot,
            this.maxSubagentDepth,
            this.mcpManager?.getSummary() ?? { servers: 0, tools: 0 },
            this.skillManager?.getSummary() ?? { count: 0, names: [] },
            matchedSkills,
            nanoInstructions,
          ),
          messages: this.messages,
          tools: TOOL_DEFINITIONS.concat(
            this.mcpManager?.getToolDefinitions() ?? [],
          ),
        })
      } finally {
        this.ui?.stopLoading()
      }

      const assistantMessage = {
        role: 'assistant',
        content: response.content,
      }
      await this.pushMessage(assistantMessage)

      finalText = extractAssistantText(response.content)
      this.ui?.renderAssistant(finalText, this.depth)

      const toolUses = response.content.filter(block => block.type === 'tool_use')
      if (toolUses.length === 0) {
        return { finalText }
      }

      for (const toolUse of toolUses) {
        const summary = summarizeToolRequest(toolUse.name, toolUse.input)
        this.ui?.renderToolStart(toolUse.name, summary, this.depth)

        let result
        if (await this.shouldDenyTool(toolUse.name, toolUse.input, summary)) {
          result = {
            ok: false,
            error: 'Denied by user approval policy.',
          }
        } else {
          this.ui?.startLoading(`running ${toolUse.name}`, this.depth)
          try {
            result = await executeTool(
              {
                workspaceRoot: this.workspaceRoot,
                delegateTask: input => this.runSubagent(input),
                mcpManager: this.mcpManager,
                skillManager: this.skillManager,
              },
              toolUse.name,
              toolUse.input,
            )
          } finally {
            this.ui?.stopLoading()
          }
        }

        this.ui?.renderToolResult(toolUse.name, result, this.depth)

        await this.pushMessage({
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: toolUse.id,
              is_error: !result.ok,
              content: formatToolResult(result),
            },
          ],
        })
      }
    }

    throw new Error(
      `Exceeded max tool rounds for one turn (${maxTurns}). Increase --max-turns if needed.`,
    )
  }

  async pushMessage(message) {
    this.messages.push(message)
    await this.transcript.appendMessage(message)
  }

  async shouldDenyTool(toolName, input, summary) {
    if (!toolRequiresApproval(toolName)) {
      return false
    }
    if (this.approvalMode === 'auto') {
      return false
    }
    const allowed = await this.ui.confirm({
      title: `${toolName} requires approval`,
      preview: summary,
      depth: this.depth,
    })
    return !allowed
  }

  async runSubagent(input) {
    if (this.depth >= this.maxSubagentDepth) {
      throw new Error(
        `Subagent depth limit reached (${this.maxSubagentDepth}). Increase --max-subagent-depth to allow more.`,
      )
    }

    const subagentSessionId = randomUUID()
    const transcript = await openTranscript(this.workspaceRoot, subagentSessionId)
    const subagent = new NanoClaudeCodeAgent({
      apiKey: this.apiKey,
      model: this.model,
      workspaceRoot: this.workspaceRoot,
      transcript,
      sessionId: subagentSessionId,
      ui: this.ui,
      approvalMode: this.approvalMode,
      maxSubagentDepth: this.maxSubagentDepth,
      mcpManager: this.mcpManager,
      skillManager: this.skillManager,
      depth: this.depth + 1,
    })

    const delegatedPrompt = [
      'You are a focused subagent working for a parent coding agent.',
      'Solve only the delegated task and return a concise summary for the parent.',
      `Task: ${input.task}`,
      input.context ? `Context:\n${input.context}` : null,
    ]
      .filter(Boolean)
      .join('\n\n')

    this.ui?.renderSubagentStart(input.task, this.depth + 1)
    const result = await subagent.runTurn(delegatedPrompt, input.max_turns ?? 4)
    const summary = result.finalText || 'Subagent completed without final text.'
    this.ui?.renderSubagentEnd(summary, this.depth + 1)

    return {
      session_id: subagentSessionId,
      summary,
    }
  }
}

function extractAssistantText(content) {
  return content
    .filter(block => block.type === 'text')
    .map(block => block.text.trim())
    .filter(Boolean)
    .join('\n\n')
}

function buildSystemPrompt(
  workspaceRoot,
  maxSubagentDepth,
  mcpSummary,
  skillSummary,
  matchedSkills,
  nanoInstructions,
) {
  return [
    'You are nano-claude-code, a concise coding agent.',
    `You are operating in the workspace: ${workspaceRoot}`,
    nanoInstructions,
    'Use tools instead of guessing. Read before editing. Prefer grep_files and list_files before broad bash exploration.',
    'Use web_search for current information and web_fetch for specific pages.',
    'Return short, direct answers after you finish the work.',
    'Editing tools:',
    '- Use edit_file for simple replacements.',
    '- Use write_file for full rewrites.',
    '- Use apply_patch for multi-file or hunk-based edits because it returns structured diffs.',
    'apply_patch format:',
    '*** Begin Patch',
    '*** Update File: path/to/file',
    '@@',
    '-old line',
    '+new line',
    '*** End Patch',
    mcpSummary.servers > 0
      ? `MCP is connected: ${mcpSummary.servers} server(s), ${mcpSummary.tools} MCP tool(s). Use MCP tools directly when they are the best fit. You can also use mcp_list_resources, mcp_read_resource, mcp_list_prompts, and mcp_get_prompt.`
      : 'No MCP servers are connected for this session.',
    skillSummary.count > 0
      ? `Skills loaded: ${skillSummary.count}. Available skills: ${skillSummary.names.join(', ')}. Use list_skills to inspect them or load_skill to read one. If the user explicitly mentions a skill, follow it closely.`
      : 'No skills are loaded for this session.',
    ...(matchedSkills.length > 0
      ? [
          'Preloaded skill instructions for this turn:',
          ...matchedSkills.map(
            skill =>
              `Skill ${skill.name}:\n${skill.content}`,
          ),
        ]
      : []),
    maxSubagentDepth > 0
      ? '- Use delegate_task for bounded side investigations or isolated implementation tasks.'
      : '- Subagent delegation is disabled in this session.',
  ].join('\n')
}

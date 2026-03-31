#!/usr/bin/env node

import process from 'node:process'
import { loadDotEnvForArgv, parseCliArgs } from './config.js'
import { openTranscript, loadMessages } from './transcript.js'
import { NanoClaudeCodeAgent } from './agent.js'
import { scaffoldNanoInstructions } from './nano.js'
import { SimpleTerminalUI } from './ui.js'
import { loadMcpConfig, MCPManager } from './mcp.js'
import { loadSkillCatalog } from './skills.js'

async function main() {
  await loadDotEnvForArgv(process.argv.slice(2))
  const options = parseCliArgs(process.argv.slice(2))
  const transcript = await openTranscript(options.workspaceRoot, options.sessionId)
  const initialMessages = options.resumeSessionId
    ? await loadMessages(options.workspaceRoot, options.resumeSessionId)
    : []

  const ui = new SimpleTerminalUI({
    interactive: !options.prompt && process.stdin.isTTY,
  })
  const skillManager = await loadSkillCatalog(
    options.workspaceRoot,
    options.skillDirs,
  )

  const mcpConfig = await loadMcpConfig(
    options.workspaceRoot,
    options.mcpConfigPath,
  )
  const mcpManager = new MCPManager({
    workspaceRoot: options.workspaceRoot,
    configPath: mcpConfig.configPath,
    serverConfigs: mcpConfig.servers,
    ui,
  })
  await mcpManager.start()

  const agent = new NanoClaudeCodeAgent({
    apiKey: process.env.ANTHROPIC_API_KEY,
    model: options.model,
    workspaceRoot: options.workspaceRoot,
    transcript,
    sessionId: options.sessionId,
    initialMessages,
    ui,
    approvalMode: options.approvalMode,
    maxSubagentDepth: options.maxSubagentDepth,
    mcpManager,
    skillManager,
  })

  ui.renderBanner({
    sessionId: options.sessionId,
    workspaceRoot: options.workspaceRoot,
    model: options.model,
    approvalMode: options.approvalMode,
    mcpSummary: mcpManager.getSummary(),
    skillSummary: skillManager.getSummary(),
  })

  if (options.prompt === '/init') {
    const result = await scaffoldNanoInstructions(options.workspaceRoot)
    ui.renderAssistant(result.summary)
    await mcpManager.close()
    ui.close()
    return
  }

  if (options.prompt) {
    try {
      await agent.runTurn(options.prompt, options.maxTurns)
    } catch (error) {
      ui.renderError(formatError(error))
      process.exitCode = 1
    } finally {
      await mcpManager.close()
      ui.close()
    }
    return
  }

  try {
    ui.renderHelp()
    while (true) {
      let line
      try {
        line = (await ui.readPrompt()).trim()
      } catch (error) {
        if (ui.consumeInterrupt()) {
          break
        }
        throw error
      }
      if (!line) {
        continue
      }
      if (line === '/exit') {
        break
      }
      if (line === '/help') {
        ui.renderHelp()
        continue
      }
      if (line === '/status') {
        ui.renderBanner({
          sessionId: options.sessionId,
          workspaceRoot: options.workspaceRoot,
          model: options.model,
          approvalMode: options.approvalMode,
          mcpSummary: mcpManager.getSummary(),
          skillSummary: skillManager.getSummary(),
        })
        continue
      }
      if (line === '/skills') {
        ui.renderSkillList(skillManager.listSkills())
        continue
      }
      if (line === '/init') {
        const result = await scaffoldNanoInstructions(options.workspaceRoot)
        ui.renderAssistant(result.summary)
        continue
      }
      if (line === '/clear') {
        ui.clearScreen()
        ui.renderBanner({
          sessionId: options.sessionId,
          workspaceRoot: options.workspaceRoot,
          model: options.model,
          approvalMode: options.approvalMode,
          mcpSummary: mcpManager.getSummary(),
          skillSummary: skillManager.getSummary(),
        })
        continue
      }
      ui.renderUser(line)
      try {
        await agent.runTurn(line, options.maxTurns)
      } catch (error) {
        ui.renderError(formatError(error))
      }
    }
  } finally {
    await mcpManager.close()
    ui.close()
  }
}

main().catch(error => {
  const message = formatError(error)
  process.stderr.write(`${message}\n`)
  process.exitCode = 1
})

function formatError(error) {
  return error instanceof Error ? error.stack ?? error.message : String(error)
}

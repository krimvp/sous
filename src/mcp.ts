#!/usr/bin/env node
// sous's MCP server for one worker: a stdio server (newline-delimited JSON-RPC 2.0) with the tools `send` and `receive`,
// the same as `sous send` and `sous receive`. Its harness starts it for the worker's turn with SOUS_RUN_DIR, SOUS_NODE and
// SOUS_TURN set, and it refuses to start without them. It writes command files and never the log, so the supervisor stays
// the only writer.
import { createInterface } from 'node:readline'
import { MAX_SENDS, MAX_WAIT_SECONDS, sendTargets, workerReceive, workerSend } from './commands/index.ts'
import { fold, readEvents } from './run/index.ts'
import { SOUS_VERSION } from './self.ts'

const { SOUS_RUN_DIR: runDir, SOUS_NODE: node, SOUS_TURN: turn } = process.env
if (!runDir || !node || !turn) {
  console.error('sous mcp: SOUS_RUN_DIR, SOUS_NODE and SOUS_TURN must be set')
  process.exit(2)
}

const SEND_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['to', 'body'],
  properties: { to: { type: 'string', description: 'The node ID of your lead or of a sibling' }, body: { type: 'string' } },
}

/** The `send` tool, with the worker's current lead and siblings in its description. */
function sendTool() {
  const { lead, siblings } = sendTargets(fold(readEvents(runDir!)), node!)
  const whom = [lead && `your lead ${lead}`, siblings.length && `your siblings ${siblings.join(', ')}`].filter(Boolean).join(' or ')
  return {
    name: 'send',
    description: `Tell ${whom || 'nobody (you have no lead or siblings)'} something they must know while you work: an interface you ` +
      `settled, a file you moved, a change of plan. ${lead ? 'Your lead sees every message. ' : ''}At most ${MAX_SENDS} messages; ` +
      'workers can receive mid-turn. No reply is guaranteed. For a required decision, return needs_input.',
    inputSchema: SEND_SCHEMA,
  }
}

const RECEIVE_TOOL = {
  name: 'receive',
  description: 'Read the messages waiting for you from your lead, your siblings or sous, without ending your turn; they are not ' +
    `delivered again. With wait_seconds (at most ${MAX_WAIT_SECONDS}), wait that long for one when none is waiting: use it when a ` +
    'sibling must tell you something before you can go on.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: { wait_seconds: { type: 'number', minimum: 0, maximum: MAX_WAIT_SECONDS, description: 'Default 0: do not wait' } },
  },
}

type Request = { jsonrpc: '2.0'; id?: number | string; method: string; params?: Record<string, any> }

/** A tool call refused before it does anything, so the model corrects it. */
const refused = (why: string) => ({ content: [{ type: 'text', text: `not done: ${why}` }], isError: true })

/** MCP protocol versions this server speaks, the latest first. */
const VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05']

async function handle(req: Request, signal?: AbortSignal): Promise<unknown> {
  switch (req.method) {
    case 'initialize':
      return {
        protocolVersion: VERSIONS.includes(req.params?.protocolVersion) ? req.params!.protocolVersion : VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'sous', version: SOUS_VERSION },
      }
    case 'ping':
      return {}
    case 'tools/list':
      return { tools: [sendTool(), RECEIVE_TOOL] }
    case 'tools/call': {
      const { name, arguments: args } = req.params ?? {}
      if (name !== 'send' && name !== 'receive') throw Object.assign(new Error(`unknown tool ${name}`), { code: -32602 })
      if (args !== undefined && (!args || typeof args !== 'object' || Array.isArray(args))) return refused('arguments must be an object')
      // An argument the tool does not take is refused, so the model corrects the call instead of trusting an empty answer.
      const takes = Object.keys((name === 'send' ? SEND_SCHEMA : RECEIVE_TOOL.inputSchema).properties)
      const unknown = Object.keys(args ?? {}).filter((k) => !takes.includes(k))
      if (unknown.length) return refused(`${name} takes ${takes.join(' and ')}, not ${unknown.join(', ')}`)
      // Nor is an argument of the wrong type turned into one: an object body would be sent as "[object Object]".
      if (name === 'send' && (typeof args?.to !== 'string' || typeof args?.body !== 'string')) return refused('send takes to and body as text')
      if (name === 'receive' && args?.wait_seconds !== undefined && typeof args.wait_seconds !== 'number') {
        return refused('receive takes wait_seconds as a number')
      }
      const r = name === 'send'
        ? workerSend(runDir!, node!, Number(turn), args!.to, args!.body)
        : await workerReceive(runDir!, node!, Number(turn), args?.wait_seconds ?? 0, signal)
      return { content: [{ type: 'text', text: r.text }], isError: !r.ok }
    }
    default:
      throw Object.assign(new Error(`method not found: ${req.method}`), { code: -32601 })
  }
}

const reply = (message: object) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')

// A disconnected or cancelled wait must never claim a later delivery.
const pending = new Map<number | string, AbortController>()
const input = createInterface({ input: process.stdin })
input.on('close', () => {
  for (const controller of pending.values()) controller.abort()
})
input.on('line', async (line) => {
  if (!line.trim()) return
  let req: Request
  try {
    req = JSON.parse(line)
  } catch {
    return reply({ id: null, error: { code: -32700, message: 'parse error' } })
  }
  if (typeof req !== 'object' || req === null || Array.isArray(req)) return reply({ id: null, error: { code: -32600, message: 'invalid request' } })
  if (req.id === undefined) {
    if (req.method === 'notifications/cancelled') pending.get(req.params?.requestId)?.abort()
    return
  }
  if (pending.has(req.id)) return reply({ id: req.id, error: { code: -32600, message: 'request ID already in use' } })
  const controller = req.method === 'tools/call' && req.params?.name === 'receive' ? new AbortController() : undefined
  if (controller) pending.set(req.id, controller)
  try {
    const result = await handle(req, controller?.signal)
    // A receive that already wrote its command finished before cancellation. Return the claimed message.
    reply({ id: req.id, result })
  } catch (err) {
    if (!controller?.signal.aborted) reply({ id: req.id, error: { code: (err as { code?: number }).code ?? -32603, message: (err as Error).message } })
  } finally {
    if (controller) pending.delete(req.id)
  }
})

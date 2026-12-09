import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConfigOption, SlashCommand } from '@shared/thread'
import { sentCompact } from './acp/agy-compact'
import type { AgentManager } from './agents'
import type { PromptBlock, SessionTarget } from './connection'
import { Diagnostics } from './diagnostics'
import type { Projects } from './projects'
import type { ScratchFolders } from './scratch'
import {
  forkSlice,
  SessionManager,
  type SessionEvents,
} from './sessions'
import { returnedFile, sessionsFile } from './storage'

let dir: string
const managers: SessionManager[] = []

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kettu-fork-fallback-'))
})

afterEach(async () => {
  const created = managers.splice(0)
  for (const sessions of created) sessions.shutdown()
  await Promise.all(created.map((sessions) => sessions.flush()))
  await rm(dir, { recursive: true, force: true })
})

function setupNonForkingAgent() {
  let nextAcp = 1
  const targets = new Map<string, SessionTarget>()
  const prompts: Array<{ sessionId: string; wire: PromptBlock[] }> = []
  const config: ConfigOption[] = [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'gemini-pro',
      choices: [
        { value: 'gemini-pro', name: 'Gemini Pro' },
        { value: 'claude-sonnet', name: 'Claude Sonnet' },
      ],
    },
  ]
  const commands: SlashCommand[] = [
    { name: 'plan', description: 'Plan before executing' },
    { name: 'goal', description: 'Run until goal completes' },
  ]
  const setConfigOption = vi.fn(async (_sessionId: string, optionId: string, value: string | boolean) =>
    config.map((opt) => (opt.id === optionId ? { ...opt, value } : opt)),
  )

  const connection = {
    isClosed: false,
    closed: new Promise<void>(() => {}),
    ownInstructions: true,
    register: (id: string, target: SessionTarget) => {
      targets.set(id, target)
    },
    unregister: (id: string) => {
      targets.delete(id)
    },
    reopen: () => {},
    newSession: vi.fn(async () => {
      const sessionId = `agy-acp-${nextAcp++}`
      return { sessionId, config }
    }),
    resumeSession: vi.fn(async () => ({ config })),
    setConfigOption,
    prompt: vi.fn(async (sessionId: string, wire: PromptBlock[]) => {
      prompts.push({ sessionId, wire })
      const target = targets.get(sessionId)
      if (target) {
        const ctx = target.context()
        target.apply({
          patches: [
            {
              op: 'entry.add',
              entry: {
                kind: 'agent',
                id: ctx.nextId(),
                markdown: `reply to ${prompts.length}`,
                attachments: [],
                streaming: false,
              },
            },
            {
              op: 'session.update',
              changes: { commands },
            },
          ],
          effects: [],
        })
      }
      return { stopReason: 'end_turn' as const, tokens: null, models: [] }
    }),
  }

  const runtime = {
    agentId: 'antigravity' as const,
    init: {
      version: '1.0.0',
      capabilities: {
        resumeSession: true,
        loadSession: false,
        forkSession: false,
        forkAtMessage: false,
        prompt: { image: false, audio: false, embeddedContext: false },
      },
    },
    connection,
  }

  const diagnostics = new Diagnostics()
  const sessions = new SessionManager({
    platform: 'win32',
    agents: {
      has: () => true,
      name: () => 'Antigravity',
      isDisabled: () => false,
      assertEnabled: () => {},
      signedIn: () => {},
      authRequired: () => {},
      hasContext: () => false,
      refreshLimits: async () => {},
      runningConfig: () => null,
      sessionsChanged: () => {},
      restoreConfig: (_agentId: string, opts: ConfigOption[]) => opts,
      status: () => ({ capabilities: runtime.init.capabilities, limits: [] }),
      whileOpening: (_agentId: string, start: Promise<unknown>) => start,
      runtime: () => runtime,
      ensureReady: async () => runtime,
    } as unknown as AgentManager,
    projects: {
      list: () => [],
      resolveDirectory: async (folder: string) => folder,
      add: async () => {},
    } as unknown as Projects,
    scratch: { contains: () => false } as unknown as ScratchFolders,
    file: sessionsFile(dir, () => {}),
    returned: returnedFile(dir, () => {}),
    portOpen: () => false,
    threads: null,
    reportsDir: path.join(dir, 'reports'),
    diagnostics,
    git: () => null,
    events: new Proxy({}, { get: () => () => {} }) as SessionEvents,
    settings: () => ({ startModes: {} }) as never,
  })
  managers.push(sessions)

  return { sessions, connection, prompts, commands, setConfigOption, diagnostics }
}

describe('universal carry-based fork fallback', () => {
  it('forks whole session and earlier replies for agents without native forkSession', async () => {
    const repo = path.join(dir, 'repo-agy')
    await mkdir(repo, { recursive: true })
    const { sessions, connection, prompts, diagnostics } = setupNonForkingAgent()
    await sessions.load()

    const created = await sessions.create({
      agentId: 'antigravity',
      projectPath: repo,
      prompt: [{ type: 'text', text: 'turn 1 question' }],
    })
    await vi.waitFor(async () => {
      const snap = await sessions.snapshot(created.id)
      if (snap.session.error) {
        throw new Error(JSON.stringify({ err: snap.session.error, logs: diagnostics.logEntries() }))
      }
      expect(snap.session.status).toBe('ready')
      expect(snap.entries.some((e) => e.kind === 'agent' && e.markdown === 'reply to 1')).toBe(true)
    })

    await sessions.prompt(created.id, [{ type: 'text', text: 'turn 2 question' }])
    await vi.waitFor(async () => {
      const snap = await sessions.snapshot(created.id)
      expect(snap.session.status).toBe('ready')
      expect(snap.entries.some((e) => e.kind === 'agent' && e.markdown === 'reply to 2')).toBe(true)
    })

    const sourceSnap = await sessions.snapshot(created.id)
    const firstAgent = sourceSnap.entries.find((e) => e.kind === 'agent' && e.markdown === 'reply to 1')!

    // 1. Whole-session fork works without native forkSession, preserves config/commands, no takeover divider
    const wholeFork = await sessions.fork(created.id)
    expect(wholeFork.id).not.toBe(created.id)
    const wholeSnap = await sessions.snapshot(wholeFork.id)
    expect(wholeSnap.entries.filter((e) => e.kind === 'takeover')).toEqual([])
    expect(wholeSnap.entries.filter((e) => e.kind === 'user')).toHaveLength(2)
    expect(wholeSnap.entries.filter((e) => e.kind === 'agent')).toHaveLength(2)
    expect(wholeSnap.session.config[0]?.value).toBe('gemini-pro')
    expect(wholeSnap.session.commands.map((c) => c.name)).toEqual(['plan', 'goal'])

    // Sending a prompt in the forked session opens a fresh ACP session and carries prior turns
    await sessions.prompt(wholeFork.id, [{ type: 'text', text: 'turn 3 on fork' }])
    await vi.waitFor(async () => {
      const snap = await sessions.snapshot(wholeFork.id)
      expect(snap.session.status).toBe('ready')
      expect(snap.entries.filter((e) => e.kind === 'agent')).toHaveLength(3)
    })
    expect(connection.newSession).toHaveBeenCalledTimes(2)
    const forkPrompt = prompts.at(-1)!
    expect(forkPrompt.sessionId).toBe('agy-acp-2')
    const combinedText = forkPrompt.wire
      .filter((b): b is Extract<PromptBlock, { type: 'text' }> => b.type === 'text')
      .map((b) => b.text)
      .join('\n')
    expect(combinedText).toContain('turn 1 question')
    expect(combinedText).toContain('turn 2 question')
    expect(combinedText).toContain('turn 3 on fork')

    // 2. Earlier-reply fork works even without messageId or forkAtMessage capability
    const earlierFork = await sessions.fork(created.id, firstAgent.id)
    const earlierSnap = await sessions.snapshot(earlierFork.id)
    expect(earlierSnap.entries.filter((e) => e.kind === 'user')).toHaveLength(1)
    expect(earlierSnap.entries.filter((e) => e.kind === 'agent')).toHaveLength(1)

    // 3. First prompt starting with a slash command keeps the slash command at block 0!
    await sessions.prompt(earlierFork.id, [{ type: 'text', text: '/plan refactor turn 1' }])
    await vi.waitFor(async () => {
      const snap = await sessions.snapshot(earlierFork.id)
      expect(snap.session.status).toBe('ready')
      expect(snap.entries.filter((e) => e.kind === 'agent')).toHaveLength(2)
    })
    const slashPrompt = prompts.at(-1)!
    expect(slashPrompt.wire[0]).toEqual({ type: 'text', text: '/plan refactor turn 1' })
    const carriedBlock = slashPrompt.wire.find(
      (b) => b.type === 'text' && b.text.includes('turn 1 question'),
    )
    expect(carriedBlock).toBeDefined()
    expect(carriedBlock?.type === 'text' ? carriedBlock.text : '').not.toContain('turn 2 question')
  })

  it('forkSlice keeps entries with point=null when agent entry lacks messageId', () => {
    const cut = forkSlice(
      {
        order: ['u-1', 'e-2', 'u-3', 'e-4'],
        byId: {
          'u-1': { kind: 'user', id: 'u-1', content: [{ type: 'text', text: 'a' }] },
          'e-2': { kind: 'agent', id: 'e-2', markdown: 'b', attachments: [], streaming: false },
          'u-3': { kind: 'user', id: 'u-3', content: [{ type: 'text', text: 'c' }] },
          'e-4': { kind: 'agent', id: 'e-4', markdown: 'd', attachments: [], streaming: false },
        },
      },
      'e-2',
    )
    expect(cut).not.toBeNull()
    expect(cut?.point).toBeNull()
    expect(cut?.entries.map((e) => e.id)).toEqual(['u-1', 'e-2'])

    expect(sentCompact([{ type: 'text', text: '  /compact' }])).toBe(true)
    expect(
      sentCompact([
        { type: 'image', mimeType: 'image/png', data: 'abc' },
        { type: 'text', text: '/compact focus on auth' },
      ]),
    ).toBe(true)
  })
})

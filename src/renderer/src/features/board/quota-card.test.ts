import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PlanLimit, SessionSummary } from '@shared/agent-host'
import type { ConfigOption } from '@shared/thread'
import type { AccountAgent } from '@renderer/lib/plan-readings'

const readPlanLimitsMock = vi.fn(async (_options?: { force?: boolean }) => {})
const openUsageMock = vi.fn()
let mockAccounts: AccountAgent[] = []
let mockSessionsById: Record<string, SessionSummary> = {}
let mockReplicas: Record<string, { state: { session: { config: ConfigOption[] } } | null }> = {}
let mockAgentsById: Record<string, { id: string; name: string; account?: unknown }> = {}

vi.mock('@renderer/lib/platform', () => ({
  platform: 'win32',
  isMac: false,
  isWindows: true,
  isWeb: false,
  isHosted: false,
}))

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}(${JSON.stringify(params)})` : key,
  }),
}))

vi.mock('@renderer/components/agents/agent-mark', () => ({
  AgentTile: ({ agent }: { agent: string }) => createElement('span', { 'data-agent-tile': agent }),
}))

vi.mock('@renderer/components/plan-limit-view', () => ({
  LimitViewSwitch: () => createElement('div', { 'data-testid': 'limit-view-switch' }),
}))

vi.mock('@renderer/features/account/plan-ring', () => ({
  useAccountsWithLimits: () => mockAccounts,
  readPlanLimits: (options?: { force?: boolean }) => readPlanLimitsMock(options),
}))

vi.mock('@renderer/features/session/composer/usage', () => ({
  PlanPart: ({ limits }: { limits: PlanLimit[] }) =>
    createElement('div', {
      'data-testid': 'plan-part',
      'data-count': String(limits.length),
      'data-windows': limits.map((l) => l.window).join(','),
    }),
}))

vi.mock('@renderer/features/sidebar/sortable-list', () => ({
  SortableList: ({ className, children }: { className?: string; children: ReactNode }) =>
    createElement('div', { className }, children),
  SortableGroup: ({
    id,
    className,
    children,
  }: {
    id: string
    className?: string
    children: (handleRef: (el: Element | null) => void) => ReactNode
  }) =>
    createElement(
      'div',
      { 'data-sortable-id': id, className },
      children(() => {}),
    ),
}))

vi.mock('@renderer/stores/sessions', () => ({
  useSessionsStore: <T>(selector: (s: { byId: Record<string, SessionSummary> }) => T) =>
    selector({ byId: mockSessionsById }),
  hostOfSession: () => null,
}))

vi.mock('@renderer/stores/threads', () => ({
  useThreadsStore: <T>(
    selector: (s: { replicas: typeof mockReplicas }) => T,
  ) => selector({ replicas: mockReplicas }),
}))

vi.mock('@renderer/stores/agents', () => ({
  agentsOn: () => ({ byId: mockAgentsById }),
  useAgentsStore: <T>(selector: (s: Record<string, never>) => T) => {
    const first = selector({})
    const second = selector({})
    if (!Object.is(first, second)) {
      throw new Error('useAgentsStore selector must return a referentially stable snapshot')
    }
    return first
  },
}))

vi.mock('@renderer/stores/view', () => ({
  openUsage: () => openUsageMock(),
  useViewStore: <T>(
    selector: (s: { main: { kind: string }; projectPath: string | null }) => T,
  ) => selector({ main: { kind: 'session' }, projectPath: null }),
}))

vi.mock('@renderer/stores/window-host', () => ({
  useWindowHost: () => ({ kind: 'host', hostId: null }),
  useHostName: () => () => 'Home',
}))

function memoryStorage() {
  const map = new Map<string, string>()
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value)
    },
    removeItem: (key: string) => {
      map.delete(key)
    },
    clear: () => map.clear(),
  }
}

const originalLocalStorage = globalThis.localStorage

const {
  BoardQuotaCard,
  clearHiddenBoardQuotaKeys,
  filterCardsForActiveSession,
  readBoardQuotaOrder,
  readHiddenBoardQuotaKeys,
  reorderBoardQuotaKeys,
  setBoardQuotaOnlyCurrent,
  toggleBoardQuotaKey,
} = await import('./quota-card')

const { planCards } = await import('@renderer/features/account/model')

function makeAccount(
  key: string,
  agentId: string,
  name: string,
  tier: string | null,
  limits?: PlanLimit[],
): AccountAgent {
  const now = Date.now()
  return {
    key,
    name,
    hostId: null,
    hostIds: [null],
    resets: null,
    agent: {
      id: agentId,
      name,
      state: 'ready',
      account: { kind: 'account', email: `${key}@example.com`, label: name, tier },
      planLimits: [],
    } as never,
    limits: limits ?? [
      {
        window: 'five_hour',
        label: '5-hour',
        usedPercent: 25,
        resetsAt: now + 3_600_000,
        state: 'ok',
        observedAt: now,
      },
    ],
  }
}

describe('BoardQuotaCard', () => {
  beforeEach(() => {
    Object.defineProperty(globalThis, 'localStorage', {
      value: memoryStorage(),
      configurable: true,
      writable: true,
    })
    readPlanLimitsMock.mockClear()
    openUsageMock.mockClear()
    const now = Date.now()
    mockAccounts = [
      makeAccount('account:antigravity:main@example.com', 'antigravity', 'Google Antigravity', 'AI Ultra', [
        {
          window: 'seven_day_gemini_models',
          label: 'Weekly · Gemini Models',
          usedPercent: 67,
          resetsAt: now + 86_400_000,
          state: 'ok',
          observedAt: now,
          models: ['Gemini 4 Neon', 'Gemini 4 Carbon'],
        },
        {
          window: 'five_hour_gemini_models',
          label: '5-hour · Gemini Models',
          usedPercent: 9,
          resetsAt: now + 3_600_000,
          state: 'ok',
          observedAt: now,
          models: ['Gemini 4 Neon', 'Gemini 4 Carbon'],
        },
        {
          window: 'seven_day_claude_and_gpt_models',
          label: 'Weekly · Claude and GPT models',
          usedPercent: 50,
          resetsAt: now + 86_400_000,
          state: 'ok',
          observedAt: now,
          models: ['Claude Opus 4.6', 'GPT-OSS 120B'],
        },
      ]),
      makeAccount('account:antigravity:alt@example.com', 'antigravity-3942', '3942', 'AI Pro'),
      makeAccount('own:opencode', 'opencode', 'OpenCode', null),
    ]
    mockSessionsById = {
      'sess-1': { id: 'sess-1', agentId: 'antigravity', projectPath: '/work' } as unknown as SessionSummary,
      'sess-alt': { id: 'sess-alt', agentId: 'antigravity-3942', projectPath: '/work' } as unknown as SessionSummary,
      'sess-codex': { id: 'sess-codex', agentId: 'codex', projectPath: '/work' } as unknown as SessionSummary,
    }
    mockAgentsById = {
      antigravity: {
        id: 'antigravity',
        name: 'Google Antigravity',
        account: { kind: 'account', email: 'main@example.com', label: 'Google Antigravity', tier: 'AI Ultra' },
      },
      'antigravity-3942': {
        id: 'antigravity-3942',
        name: '3942',
        account: { kind: 'account', email: 'alt@example.com', label: '3942', tier: 'AI Pro' },
      },
      codex: { id: 'codex', name: 'Codex' },
    }
    mockReplicas = {
      'sess-1': {
        state: {
          session: {
            config: [
              {
                id: 'model',
                name: 'Model',
                category: 'model',
                type: 'select',
                value: 'gemini-4-neon-extra',
                choices: [{ value: 'gemini-4-neon-extra', name: 'Gemini 4 Neon Extra' }],
              },
            ],
          },
        },
      },
    }
  })

  afterEach(() => {
    Object.defineProperty(globalThis, 'localStorage', {
      value: originalLocalStorage,
      configurable: true,
      writable: true,
    })
  })

  it('renders all accounts with wave PlanPart cards by default', () => {
    const html = renderToStaticMarkup(createElement(BoardQuotaCard, { sessionId: 'sess-1' }))
    expect(html).toContain('kb-quota-card')
    expect(html).toContain('Google Antigravity')
    expect(html).toContain('3942')
    expect(html).toContain('OpenCode')
    expect(html.match(/data-testid="plan-part"/g)).toHaveLength(3)
  })

  it('filters hidden accounts persisted in localStorage and supports restoring all', () => {
    expect(readHiddenBoardQuotaKeys()).toEqual([])

    expect(toggleBoardQuotaKey('account:antigravity:main@example.com')).toEqual([
      'account:antigravity:main@example.com',
    ])
    let html = renderToStaticMarkup(createElement(BoardQuotaCard, { sessionId: 'sess-1' }))
    expect(html).not.toContain('Google Antigravity')
    expect(html).toContain('OpenCode')
    expect(html).toContain('kb-quota-count')

    toggleBoardQuotaKey('account:antigravity:alt@example.com')
    toggleBoardQuotaKey('own:opencode')
    html = renderToStaticMarkup(createElement(BoardQuotaCard, { sessionId: 'sess-1' }))
    expect(html).toContain('kb-quota-empty')
    expect(html).toContain('quota.showAll')

    clearHiddenBoardQuotaKeys()
    expect(readHiddenBoardQuotaKeys()).toEqual([])
    html = renderToStaticMarkup(createElement(BoardQuotaCard, { sessionId: 'sess-1' }))
    expect(html).toContain('Google Antigravity')
    expect(html).toContain('3942')
    expect(html).toContain('OpenCode')
  })

  it('shows only the active account and active model group when onlyCurrent is enabled', () => {
    setBoardQuotaOnlyCurrent(true)

    // sess-1 runs Google Antigravity + Gemini 4 Neon Extra -> only Google Antigravity's Gemini group.
    const geminiHtml = renderToStaticMarkup(createElement(BoardQuotaCard, { sessionId: 'sess-1' }))
    expect(geminiHtml).toContain('Google Antigravity')
    expect(geminiHtml).not.toContain('3942')
    expect(geminiHtml).not.toContain('OpenCode')
    expect(geminiHtml).toContain('data-windows="seven_day_gemini_models,five_hour_gemini_models"')
    expect(geminiHtml).not.toContain('claude_and_gpt_models')

    // Switching sess-1 model to Claude Opus narrows to Claude and GPT group instead.
    const cards = planCards(mockAccounts, Date.now())
    const claudeFiltered = filterCardsForActiveSession(cards, {
      hostId: null,
      agentId: 'antigravity',
      agentName: 'Google Antigravity',
      accountKey: 'account:antigravity:main@example.com',
      modelValue: 'claude-opus-4-6',
      modelName: 'Claude Opus 4.6',
      modelId: 'claude-opus-4-6',
    })
    expect(claudeFiltered).toHaveLength(1)
    expect(claudeFiltered[0]!.limits.map((l) => l.window)).toEqual([
      'seven_day_claude_and_gpt_models',
    ])

    // sess-alt runs 3942 -> shows only 3942.
    const altHtml = renderToStaticMarkup(createElement(BoardQuotaCard, { sessionId: 'sess-alt' }))
    expect(altHtml).toContain('3942')
    expect(altHtml).not.toContain('Google Antigravity')

    // sess-codex has no plan limits -> shows helpful emptyCurrent notice with Show all button.
    const codexHtml = renderToStaticMarkup(createElement(BoardQuotaCard, { sessionId: 'sess-codex' }))
    expect(codexHtml).toContain('quota.emptyCurrent')
    expect(codexHtml).toContain('quota.showAll')
  })

  it('persists custom drag-and-drop card ordering in plan-card-order', () => {
    const initial = [
      'account:antigravity:main@example.com',
      'account:antigravity:alt@example.com',
      'own:opencode',
    ]
    const next = reorderBoardQuotaKeys(initial, 2, 0)
    expect(next).toEqual([
      'own:opencode',
      'account:antigravity:main@example.com',
      'account:antigravity:alt@example.com',
    ])
    expect(readBoardQuotaOrder()).toEqual(next)

    const html = renderToStaticMarkup(createElement(BoardQuotaCard, { sessionId: 'sess-1' }))
    expect(html.indexOf('OpenCode')).toBeLessThan(html.indexOf('Google Antigravity'))
    expect(html.indexOf('Google Antigravity')).toBeLessThan(html.indexOf('3942'))
  })

  it('returns empty markup when there are no accounts with plan limits', () => {
    mockAccounts = []
    expect(renderToStaticMarkup(createElement(BoardQuotaCard, { sessionId: 'sess-1' }))).toBe('')
  })
})

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AccountAgent } from '@renderer/lib/plan-readings'

const readPlanLimitsMock = vi.fn(async () => {})
const openUsageMock = vi.fn()
let mockAccounts: AccountAgent[] = []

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
  readPlanLimits: () => readPlanLimitsMock(),
}))

vi.mock('@renderer/features/session/composer/usage', () => ({
  PlanPart: ({ limits }: { limits: unknown[] }) =>
    createElement('div', { 'data-testid': 'plan-part', 'data-count': String(limits.length) }),
}))

vi.mock('@renderer/stores/view', () => ({
  openUsage: () => openUsageMock(),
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
  readHiddenBoardQuotaKeys,
  toggleBoardQuotaKey,
} = await import('./quota-card')

function makeAccount(
  key: string,
  agentId: 'antigravity' | 'opencode',
  name: string,
  tier: string | null,
): AccountAgent {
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
      account: { email: `${key}@example.com`, label: name, tier },
      planLimits: [],
    } as never,
    limits: [
      {
        window: 'five_hour',
        usedPercent: 25,
        resetsAt: Date.now() + 3_600_000,
        observedAt: Date.now(),
        model: null,
      } as never,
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
    mockAccounts = [
      makeAccount('acc-agy', 'antigravity', 'Google Antigravity', 'AI Ultra'),
      makeAccount('acc-oc', 'opencode', 'OpenCode', null),
    ]
  })

  afterEach(() => {
    Object.defineProperty(globalThis, 'localStorage', {
      value: originalLocalStorage,
      configurable: true,
      writable: true,
    })
  })

  it('renders all accounts with wave PlanPart cards by default', () => {
    const html = renderToStaticMarkup(createElement(BoardQuotaCard))
    expect(html).toContain('kb-quota-card')
    expect(html).toContain('Google Antigravity')
    expect(html).toContain('OpenCode')
    expect(html).toContain('AI Ultra')
    expect(html.match(/data-testid="plan-part"/g)).toHaveLength(2)
  })

  it('filters hidden accounts persisted in localStorage and supports restoring all', () => {
    expect(readHiddenBoardQuotaKeys()).toEqual([])

    // Hide the first account.
    expect(toggleBoardQuotaKey('acc-agy')).toEqual(['acc-agy'])
    let html = renderToStaticMarkup(createElement(BoardQuotaCard))
    expect(html).not.toContain('Google Antigravity')
    expect(html).toContain('OpenCode')
    expect(html).toContain('kb-quota-count')

    // Hide the second account -> shows empty-filter prompt with Show all action.
    expect(toggleBoardQuotaKey('acc-oc')).toEqual(['acc-agy', 'acc-oc'])
    html = renderToStaticMarkup(createElement(BoardQuotaCard))
    expect(html).toContain('kb-quota-empty')
    expect(html).toContain('quota.showAll')

    // Restore all accounts.
    clearHiddenBoardQuotaKeys()
    expect(readHiddenBoardQuotaKeys()).toEqual([])
    html = renderToStaticMarkup(createElement(BoardQuotaCard))
    expect(html).toContain('Google Antigravity')
    expect(html).toContain('OpenCode')
  })

  it('returns empty markup when there are no accounts with plan limits', () => {
    mockAccounts = []
    expect(renderToStaticMarkup(createElement(BoardQuotaCard))).toBe('')
  })
})

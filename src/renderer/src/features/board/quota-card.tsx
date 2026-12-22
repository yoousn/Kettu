import { useEffect, useId, useMemo, useRef, useState } from 'react'
import {
  ArrowRight01Icon,
  DragDropVerticalIcon,
  FilterHorizontalIcon,
  RefreshIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { PlanLimit } from '@shared/agent-host'
import type { AgentId, ConfigOption } from '@shared/thread'
import { AgentTile } from '@renderer/components/agents/agent-mark'
import { LimitViewSwitch } from '@renderer/components/plan-limit-view'
import { Button } from '@renderer/components/ui/button'
import { joinPlanTier, planCards, popoverCards, type PlanCard } from '@renderer/features/account/model'
import { readPlanLimits, useAccountsWithLimits } from '@renderer/features/account/plan-ring'
import { PlanPart } from '@renderer/features/session/composer/usage'
import { PaneIcon } from '@renderer/features/shell/panel-button'
import { SortableGroup, SortableList } from '@renderer/features/sidebar/sortable-list'
import { balanceLabel, monthDayTime, planBalance } from '@renderer/lib/format'
import { hostOfPath } from '@renderer/lib/host-paths'
import { accountCardKey, accountKey, ownKey, type CardResets } from '@renderer/lib/plan-readings'
import { readJson, writeJson } from '@renderer/lib/storage'
import { useNow } from '@renderer/lib/use-now'
import { agentsOn, useAgentsStore } from '@renderer/stores/agents'
import { PLAN_CARD_ORDER_KEY, setPlanCardOrder, usePlanOrderStore } from '@renderer/stores/plan-order'
import { hostOfSession, useSessionsStore } from '@renderer/stores/sessions'
import { useThreadsStore } from '@renderer/stores/threads'
import { openUsage, useViewStore } from '@renderer/stores/view'
import { useHostName, useWindowHost } from '@renderer/stores/window-host'

const BOARD_QUOTA_HIDDEN_KEY = 'board-quota-hidden-accounts'
const BOARD_QUOTA_ONLY_CURRENT_KEY = 'board-quota-only-current'
const BOARD_QUOTA_OPEN_KEY = 'board-quota-open'

const prefsListeners = new Set<() => void>()

function emitPrefsChange(): void {
  for (const listener of prefsListeners) listener()
}

export function readHiddenBoardQuotaKeys(): string[] {
  const stored = readJson<unknown>(BOARD_QUOTA_HIDDEN_KEY, [])
  return Array.isArray(stored) ? stored.filter((item): item is string => typeof item === 'string') : []
}

function writeHiddenKeys(keys: string[]): void {
  writeJson(BOARD_QUOTA_HIDDEN_KEY, keys)
  emitPrefsChange()
}

export function toggleBoardQuotaKey(key: string): string[] {
  const current = readHiddenBoardQuotaKeys()
  const next = current.includes(key)
    ? current.filter((item) => item !== key)
    : [...current, key]
  writeHiddenKeys(next)
  return next
}

export function clearHiddenBoardQuotaKeys(): void {
  if (readHiddenBoardQuotaKeys().length > 0) writeHiddenKeys([])
}

export function readBoardQuotaOnlyCurrent(): boolean {
  const stored = readJson<unknown>(BOARD_QUOTA_ONLY_CURRENT_KEY, false)
  return stored === true
}

export function setBoardQuotaOnlyCurrent(enabled: boolean): void {
  writeJson(BOARD_QUOTA_ONLY_CURRENT_KEY, enabled)
  emitPrefsChange()
}

export function readBoardQuotaOrder(): string[] {
  const stored = readJson<unknown>(PLAN_CARD_ORDER_KEY, [])
  return Array.isArray(stored) ? stored.filter((item): item is string => typeof item === 'string') : []
}

/** Moves `visibleKeys[from]` to `to` while keeping hidden/other-host keys in their relative slots. */
export function reorderBoardQuotaKeys(
  visibleKeys: readonly string[],
  from: number,
  to: number,
): string[] {
  if (from === to || !visibleKeys[from] || !visibleKeys[to]) return readBoardQuotaOrder()
  const reordered = [...visibleKeys]
  const [moved] = reordered.splice(from, 1)
  reordered.splice(to, 0, moved)
  const visibleSet = new Set(visibleKeys)
  const nextVisible = reordered.values()
  const current = readBoardQuotaOrder()
  const next = [...new Set([...current, ...visibleKeys])].map((key) =>
    visibleSet.has(key) ? (nextVisible.next().value ?? key) : key,
  )
  setPlanCardOrder(next)
  emitPrefsChange()
  return next
}

function readCardOpen(): boolean {
  const stored = readJson<unknown>(BOARD_QUOTA_OPEN_KEY, true)
  return typeof stored === 'boolean' ? stored : true
}

function writeCardOpen(open: boolean): void {
  writeJson(BOARD_QUOTA_OPEN_KEY, open)
  emitPrefsChange()
}

function useBoardQuotaPrefs(): {
  hidden: Set<string>
  onlyCurrent: boolean
  order: string[]
  open: boolean
  toggleAccount: (key: string) => void
  setOnlyCurrent: (enabled: boolean) => void
  moveCards: (visibleKeys: readonly string[], from: number, to: number) => void
  showAll: () => void
  toggleOpen: () => void
} {
  const [hiddenKeys, setHiddenKeys] = useState<string[]>(readHiddenBoardQuotaKeys)
  const [onlyCurrent, setOnlyCurrentState] = useState<boolean>(readBoardQuotaOnlyCurrent)
  const [order, setOrder] = useState<string[]>(readBoardQuotaOrder)
  const [open, setOpen] = useState<boolean>(readCardOpen)

  useEffect(() => {
    const sync = (): void => {
      setHiddenKeys(readHiddenBoardQuotaKeys())
      setOnlyCurrentState(readBoardQuotaOnlyCurrent())
      setOrder(readBoardQuotaOrder())
      setOpen(readCardOpen())
    }
    prefsListeners.add(sync)
    const unsubPlanOrder = usePlanOrderStore.subscribe((state) => {
      setOrder(state.order)
    })
    return () => {
      prefsListeners.delete(sync)
      unsubPlanOrder()
    }
  }, [])

  const hidden = useMemo(() => new Set(hiddenKeys), [hiddenKeys])

  const toggleAccount = (key: string): void => {
    if (readBoardQuotaOnlyCurrent()) {
      writeJson(BOARD_QUOTA_ONLY_CURRENT_KEY, false)
    }
    toggleBoardQuotaKey(key)
  }

  const setOnlyCurrent = (enabled: boolean): void => {
    setBoardQuotaOnlyCurrent(enabled)
  }

  const moveCards = (visibleKeys: readonly string[], from: number, to: number): void => {
    reorderBoardQuotaKeys(visibleKeys, from, to)
  }

  const showAll = (): void => {
    if (readBoardQuotaOnlyCurrent()) writeJson(BOARD_QUOTA_ONLY_CURRENT_KEY, false)
    writeHiddenKeys([])
  }

  const toggleOpen = (): void => {
    writeCardOpen(!readCardOpen())
  }

  return {
    hidden,
    onlyCurrent,
    order,
    open,
    toggleAccount,
    setOnlyCurrent,
    moveCards,
    showAll,
    toggleOpen,
  }
}

export interface ActiveSessionQuotaTarget {
  hostId: string | null
  agentId: AgentId | null
  agentName: string | null
  accountKey: string | null
  modelValue: string | null
  modelName: string | null
  modelId: string | null
}

function readActiveModel(config: readonly ConfigOption[] | null): {
  modelValue: string | null
  modelName: string | null
  modelId: string | null
} {
  if (!config) return { modelValue: null, modelName: null, modelId: null }
  const modelOpt = config.find((opt) => opt.category === 'model' || opt.id === 'model')
  const modelValue =
    typeof modelOpt?.value === 'string' && modelOpt.value.trim().length > 0
      ? modelOpt.value.trim()
      : null
  if (!modelValue) return { modelValue: null, modelName: null, modelId: null }
  const choice = modelOpt?.choices?.find((item) => item.value === modelValue)
  return {
    modelValue,
    modelName: choice?.name?.trim() || null,
    modelId: choice?.modelId?.trim() || null,
  }
}

function useActiveSessionQuotaTarget(sessionId: string): ActiveSessionQuotaTarget {
  const summary = useSessionsStore((s) => s.byId[sessionId])
  const main = useViewStore((s) => s.main)
  const projectPath = useViewStore((s) => s.projectPath)
  const config = useThreadsStore((s) => s.replicas[sessionId]?.state?.session.config ?? null)

  const resolved = useMemo((): { hostId: string | null; agentId: AgentId | null } => {
    if (summary) {
      return { hostId: hostOfSession(summary), agentId: summary.agentId }
    }
    if (main.kind === 'new' && main.agentId) {
      const hostId = main.noProject
        ? (main.hostId ?? null)
        : projectPath
          ? hostOfPath(projectPath)
          : (main.hostId ?? null)
      return { hostId, agentId: main.agentId }
    }
    return { hostId: null, agentId: null }
  }, [summary, main, projectPath])

  const agentStatus = useAgentsStore((s) =>
    resolved.agentId ? (agentsOn(s, resolved.hostId).byId[resolved.agentId] ?? null) : null,
  )

  const agentInfo = useMemo(() => {
    if (!resolved.agentId) return { name: null, key: null }
    if (!agentStatus) return { name: null, key: ownKey(resolved.hostId, resolved.agentId) }
    const acct = accountKey(agentStatus)
    return {
      name: agentStatus.name,
      key: acct === null ? ownKey(resolved.hostId, resolved.agentId) : accountCardKey(acct),
    }
  }, [resolved.agentId, resolved.hostId, agentStatus])

  const model = useMemo(() => readActiveModel(config), [config])

  return {
    hostId: resolved.hostId,
    agentId: resolved.agentId,
    agentName: agentInfo.name,
    accountKey: agentInfo.key,
    ...model,
  }
}

function normalizeModelText(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

const MODEL_FAMILIES = [
  'gemini',
  'claude',
  'opus',
  'sonnet',
  'haiku',
  'gpt',
  'codex',
  'deepseek',
  'qwen',
  'glm',
  'kimi',
  'minimax',
] as const

function isScopedLimit(limit: PlanLimit): boolean {
  return (
    (Array.isArray(limit.models) && limit.models.length > 0) ||
    /^(seven_day|five_hour|monthly)_/.test(limit.window)
  )
}

function limitMatchesModel(limit: PlanLimit, candidates: readonly string[]): boolean {
  if (candidates.length === 0) return false
  if (Array.isArray(limit.models) && limit.models.length > 0) {
    for (const listed of limit.models) {
      const normListed = normalizeModelText(listed)
      if (!normListed) continue
      for (const candidate of candidates) {
        if (
          candidate === normListed ||
          candidate.includes(normListed) ||
          normListed.includes(candidate)
        ) {
          return true
        }
      }
    }
  }
  const scopeText = normalizeModelText(`${limit.window} ${limit.label}`)
  for (const family of MODEL_FAMILIES) {
    const candidateHas = candidates.some((c) => c.includes(family))
    if (candidateHas && scopeText.includes(family)) return true
  }
  return false
}

function narrowCardLimitsToModel(
  card: PlanCard,
  target: ActiveSessionQuotaTarget,
): PlanCard {
  const scoped = card.limits.filter(isScopedLimit)
  if (scoped.length === 0) return card
  const distinctGroups = new Set(
    scoped.map((limit) =>
      limit.models && limit.models.length > 0
        ? limit.models.join('|')
        : limit.window.replace(/^(seven_day|five_hour|monthly)_/, ''),
    ),
  )
  if (distinctGroups.size < 2) return card

  const rawCandidates = [target.modelName, target.modelId, target.modelValue]
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
    .flatMap((value) => {
      const slash = value.indexOf('/')
      const stripped = slash >= 0 ? value.slice(slash + 1) : value
      return [normalizeModelText(value), normalizeModelText(stripped)]
    })
    .filter(Boolean)
  const candidates = [...new Set(rawCandidates)]
  if (candidates.length === 0) return card

  const matchedScoped = scoped.filter((limit) => limitMatchesModel(limit, candidates))
  if (matchedScoped.length === 0 || matchedScoped.length === scoped.length) return card

  const matchedSet = new Set(matchedScoped)
  const wholePlan = card.limits.filter((limit) => !isScopedLimit(limit))
  const nextLimits = card.limits.filter(
    (limit) => matchedSet.has(limit) || wholePlan.includes(limit),
  )
  return nextLimits.length > 0 ? { ...card, limits: nextLimits } : card
}

/**
 * Selects only the card(s) belonging to the active session's agent/account (and narrows multi-group
 * accounts such as Antigravity to the active model's quota group when resolvable).
 */
export function filterCardsForActiveSession(
  cards: readonly PlanCard[],
  target: ActiveSessionQuotaTarget,
): PlanCard[] {
  if (!target.agentId && !target.accountKey) return [...cards]

  let matched: PlanCard[] = []
  if (target.accountKey) {
    const exact = cards.filter((card) => card.key === target.accountKey)
    if (exact.length > 0) {
      matched = exact
    } else {
      const prefix = `${target.accountKey}:`
      const providerCards = cards.filter((card) => card.key.startsWith(prefix))
      if (providerCards.length > 0) {
        const providerHint =
          target.modelValue && target.modelValue.includes('/')
            ? target.modelValue.slice(0, target.modelValue.indexOf('/')).toLowerCase()
            : null
        const exactProvider = providerHint
          ? providerCards.filter((card) => {
              const suffix = card.key.slice(prefix.length).toLowerCase()
              return suffix === providerHint || suffix.includes(providerHint)
            })
          : []
        matched = exactProvider.length > 0 ? exactProvider : providerCards
      }
    }
  }

  if (matched.length === 0 && target.agentId) {
    matched = cards.filter(
      (card) => card.agentId === target.agentId && card.hostIds.includes(target.hostId),
    )
  }

  return matched.map((card) => narrowCardLimitsToModel(card, target))
}

/**
 * Right-hand Board card displaying account plan limits with the liquid-wave tile layout,
 * per-account visibility filter, "current model only" mode, and drag-to-reorder sorting.
 */
export function BoardQuotaCard({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation('board')
  const now = useNow()
  const accounts = useAccountsWithLimits()
  const {
    hidden,
    onlyCurrent,
    order,
    open,
    toggleAccount,
    setOnlyCurrent,
    moveCards,
    showAll,
    toggleOpen,
  } = useBoardQuotaPrefs()
  const rawCards = useMemo(() => planCards(accounts, now), [accounts, now])
  const orderedCards = useMemo(() => popoverCards(rawCards, null, order), [rawCards, order])
  const activeTarget = useActiveSessionQuotaTarget(sessionId)

  const [filterOpen, setFilterOpen] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const windowHost = useWindowHost()
  const hostName = useHostName()
  const bodyId = useId()
  const filterId = useId()

  const hostViewKey = windowHost.kind === 'all' ? '*' : (windowHost.hostId ?? '')
  useEffect(() => {
    void readPlanLimits()
  }, [hostViewKey])

  useEffect(() => {
    return () => {
      if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current)
    }
  }, [])

  if (orderedCards.length === 0) return null

  const visibleCards = onlyCurrent
    ? filterCardsForActiveSession(orderedCards, activeTarget)
    : orderedCards.filter((card) => !hidden.has(card.key))
  const hiddenCount = orderedCards.filter((card) => hidden.has(card.key)).length
  const filterActive = onlyCurrent || hiddenCount > 0
  const canDragCards = !onlyCurrent && visibleCards.length > 1
  const canDragFilter = orderedCards.length > 1

  const handleRefresh = (): void => {
    if (refreshing) return
    setRefreshing(true)
    const startedAt = Date.now()
    void readPlanLimits({ force: true }).finally(() => {
      const wait = Math.max(0, 420 - (Date.now() - startedAt))
      if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current)
      refreshTimerRef.current = setTimeout(() => {
        refreshTimerRef.current = null
        setRefreshing(false)
      }, wait)
    })
  }

  return (
    <section
      className="kb-sec kb-quota-card"
      data-open={open}
      aria-label={t('quota.title')}
    >
      <div className="kb-sec-top kb-quota-head">
        <button
          type="button"
          className="kb-sec-trigger"
          aria-expanded={open}
          aria-controls={bodyId}
          onClick={toggleOpen}
        >
          <PaneIcon icon={ArrowRight01Icon} size={11} className="kb-sec-caret" />
          <span className="kb-sec-title">{t('quota.title')}</span>
          {open && onlyCurrent && (
            <span className="kb-quota-count">{t('quota.currentBadge')}</span>
          )}
          {open && !onlyCurrent && hiddenCount > 0 && (
            <span className="kb-quota-count">
              {t('quota.selectedCount', {
                shown: visibleCards.length,
                total: orderedCards.length,
              })}
            </span>
          )}
          <span className="kb-rollup">
            <span className="kb-rollup-text">
              {t('quota.rollup', { count: visibleCards.length })}
            </span>
          </span>
        </button>

        {open && (
          <div className="kb-quota-controls">
            <LimitViewSwitch />
            <button
              type="button"
              className="kb-quota-icon-btn"
              aria-label={t('quota.filter')}
              aria-expanded={filterOpen}
              aria-controls={filterId}
              data-active={filterOpen || filterActive ? 'true' : undefined}
              title={t('quota.filter')}
              onClick={() => setFilterOpen((prev) => !prev)}
            >
              <PaneIcon icon={FilterHorizontalIcon} size={12} />
            </button>
            <button
              type="button"
              className="kb-quota-icon-btn"
              aria-label={t('quota.refresh')}
              title={t('quota.refresh')}
              disabled={refreshing}
              onClick={handleRefresh}
            >
              <PaneIcon
                icon={RefreshIcon}
                size={12}
                className={refreshing ? 'kb-icon-spin' : undefined}
              />
            </button>
          </div>
        )}
      </div>

      <div id={bodyId} className="kb-sec-fold">
        <div className="kb-sec-body">
          <div className="kb-quota-body">
            {filterOpen && (
              <div
                id={filterId}
                className="kb-quota-filter"
                role="region"
                aria-label={t('quota.filter')}
              >
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={onlyCurrent}
                  className="kb-quota-filter__mode"
                  data-checked={onlyCurrent ? 'true' : 'false'}
                  onClick={() => setOnlyCurrent(!onlyCurrent)}
                >
                  <span className="kb-quota-check" aria-hidden>
                    {onlyCurrent && <PaneIcon icon={Tick02Icon} size={10} />}
                  </span>
                  <span className="kb-quota-filter__mode-copy">
                    <span className="kb-quota-filter__mode-title">{t('quota.onlyCurrent')}</span>
                    <span className="kb-quota-filter__mode-hint">{t('quota.onlyCurrentHint')}</span>
                  </span>
                </button>

                <div className="kb-quota-filter__divider" aria-hidden />

                <div className="kb-quota-filter__head">
                  <span className="kb-quota-filter__hint">{t('quota.filterHint')}</span>
                  {filterActive && (
                    <button type="button" className="kb-quota-filter__all" onClick={showAll}>
                      {t('quota.showAll')}
                    </button>
                  )}
                </div>

                <SortableList
                  className="kb-quota-filter__list"
                  onMove={(from, to) =>
                    moveCards(
                      orderedCards.map((c) => c.key),
                      from,
                      to,
                    )
                  }
                >
                  {orderedCards.map((card, index) => {
                    const checked = !hidden.has(card.key)
                    const plan = formatCardPlan(card)
                    return (
                      <SortableGroup
                        key={card.key}
                        id={card.key}
                        index={index}
                        disabled={!canDragFilter}
                        className="kb-quota-filter__slot"
                      >
                        {(handleRef) => (
                          <div
                            ref={handleRef}
                            className="kb-quota-filter__item"
                            data-dimmed={onlyCurrent ? 'true' : undefined}
                            data-sortable={canDragFilter ? 'true' : undefined}
                          >
                            {canDragFilter && (
                              <span
                                className="kb-quota-drag-grip"
                                title={t('quota.reorderHint')}
                                aria-hidden
                              >
                                <PaneIcon icon={DragDropVerticalIcon} size={11} />
                              </span>
                            )}
                            <button
                              type="button"
                              role="checkbox"
                              aria-checked={onlyCurrent ? false : checked}
                              className="kb-quota-filter__row"
                              data-checked={!onlyCurrent && checked ? 'true' : 'false'}
                              onClick={() => toggleAccount(card.key)}
                            >
                              <span className="kb-quota-check" aria-hidden>
                                {!onlyCurrent && checked && (
                                  <PaneIcon icon={Tick02Icon} size={10} />
                                )}
                              </span>
                              <AgentTile agent={card.agentId} hostId={card.hostId} size={15} />
                              <span className="kb-quota-filter__name">{card.name}</span>
                              {plan && <span className="kb-quota-filter__tier">{plan}</span>}
                            </button>
                          </div>
                        )}
                      </SortableGroup>
                    )
                  })}
                </SortableList>
              </div>
            )}

            {visibleCards.length === 0 ? (
              <div className="kb-quota-empty">
                <span className="kb-quota-empty__title">
                  {onlyCurrent ? t('quota.emptyCurrent') : t('quota.emptyFiltered')}
                </span>
                <span className="kb-quota-empty__hint">
                  {onlyCurrent
                    ? activeTarget.agentName
                      ? t('quota.emptyCurrentHint', { agent: activeTarget.agentName })
                      : t('quota.emptyCurrentGeneric')
                    : t('quota.emptyFilteredHint')}
                </span>
                <Button variant="outline" size="xs" onClick={showAll}>
                  {t('quota.showAll')}
                </Button>
              </div>
            ) : (
              <SortableList
                className="kb-quota-list"
                onMove={(from, to) =>
                  moveCards(
                    visibleCards.map((c) => c.key),
                    from,
                    to,
                  )
                }
              >
                {visibleCards.map((card, index) => {
                  const hosts =
                    windowHost.kind === 'all' ? card.hostIds.map(hostName).join(' · ') : null
                  const plan = formatCardPlan(card)
                  const hasFooter = card.balances.length > 0 || Boolean(card.resets)
                  return (
                    <SortableGroup
                      key={card.key}
                      id={card.key}
                      index={index}
                      disabled={!canDragCards}
                      className="kb-quota-slot"
                    >
                      {(handleRef) => (
                        <div
                          ref={handleRef}
                          className="kb-quota-item"
                          data-sortable={canDragCards ? 'true' : undefined}
                        >
                          <div className="kb-quota-item__bar">
                            {canDragCards && (
                              <span
                                className="kb-quota-drag-grip kb-quota-drag-grip--card"
                                title={t('quota.reorderHint')}
                                aria-hidden
                              >
                                <PaneIcon icon={DragDropVerticalIcon} size={11} />
                              </span>
                            )}
                            <button
                              type="button"
                              className="kb-quota-item__head"
                              title={t('quota.openUsage')}
                              onClick={() => openUsage()}
                            >
                              <span className="kb-quota-item__who">
                                <AgentTile agent={card.agentId} hostId={card.hostId} size={16} />
                                <span className="kb-quota-item__name">{card.name}</span>
                              </span>
                              {plan ? (
                                <span className="kettu-ctx__tier">{plan}</span>
                              ) : (
                                hosts && <span className="kb-quota-item__host">{hosts}</span>
                              )}
                            </button>
                          </div>
                          {plan && hosts && <div className="kb-quota-item__host">{hosts}</div>}
                          {card.limits.length > 0 && (
                            <div className="w-full">
                              <PlanPart
                                limits={card.limits}
                                account={card.account}
                                showHeader={false}
                              />
                            </div>
                          )}
                          {hasFooter && (
                            <BoardQuotaFooter balances={card.balances} resets={card.resets} />
                          )}
                        </div>
                      )}
                    </SortableGroup>
                  )
                })}
              </SortableList>
            )}
          </div>
        </div>
      </div>
    </section>
  )
}

function formatCardPlan(card: PlanCard): string | null {
  const rawPlan = card.account?.label ? joinPlanTier(card.account.label, card.account.tier) : null
  return rawPlan && rawPlan !== card.name ? rawPlan : card.tier
}

function BoardQuotaFooter({
  balances,
  resets,
}: {
  balances: PlanCard['balances']
  resets: CardResets | null
}) {
  const { t } = useTranslation('usage')
  return (
    <div className="kettu-plan-hover__foot w-full">
      {balances.map((balance) => (
        <div key={`${balance.label}/${balance.currency}`} className="kettu-plan-hover__foot-row">
          <span className="min-w-0 truncate">{balanceLabel(balance.label)}</span>
          <span className="kettu-plan-hover__foot-val tabular">
            {planBalance(
              balance.amount,
              balance.currency,
              balance.currency === 'credits'
                ? t('limits.units.credits')
                : balance.currency === 'requests'
                  ? t('limits.units.premiumRequests')
                  : balance.currency,
            )}
          </span>
        </div>
      ))}
      {resets &&
        (resets.each && resets.each.length === 1 ? (
          <div className="kettu-plan-hover__foot-row">
            <span className="min-w-0 truncate">{t('resets.count', { count: resets.count })}</span>
            <span className="kettu-plan-hover__foot-val tabular">
              {resets.each[0]!.until === null
                ? t('resets.never')
                : t('resets.until', { time: monthDayTime(resets.each[0]!.until) })}
            </span>
          </div>
        ) : (
          <div className="flex flex-col gap-0.5">
            <div className="kettu-plan-hover__foot-row">
              <span className="min-w-0 truncate">{t('resets.count', { count: resets.count })}</span>
              {!resets.each && (
                <span className="kettu-plan-hover__foot-val">{t('resets.unknown')}</span>
              )}
            </div>
            {resets.each?.map((credit) => (
              <div key={credit.id} className="truncate text-right text-secondary tabular">
                {credit.until === null
                  ? t('resets.never')
                  : t('resets.until', { time: monthDayTime(credit.until) })}
              </div>
            ))}
          </div>
        ))}
    </div>
  )
}

import { useEffect, useId, useMemo, useRef, useState } from 'react'
import {
  ArrowRight01Icon,
  FilterHorizontalIcon,
  RefreshIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { AgentTile } from '@renderer/components/agents/agent-mark'
import { LimitViewSwitch } from '@renderer/components/plan-limit-view'
import { Button } from '@renderer/components/ui/button'
import { joinPlanTier, planCards, popoverCards, type PlanCard } from '@renderer/features/account/model'
import { readPlanLimits, useAccountsWithLimits } from '@renderer/features/account/plan-ring'
import { PlanPart } from '@renderer/features/session/composer/usage'
import { PaneIcon } from '@renderer/features/shell/panel-button'
import { balanceLabel, monthDayTime, planBalance } from '@renderer/lib/format'
import type { CardResets } from '@renderer/lib/plan-readings'
import { readJson, writeJson } from '@renderer/lib/storage'
import { useNow } from '@renderer/lib/use-now'
import { openUsage } from '@renderer/stores/view'
import { useHostName, useWindowHost } from '@renderer/stores/window-host'

const BOARD_QUOTA_HIDDEN_KEY = 'board-quota-hidden-accounts'
const BOARD_QUOTA_OPEN_KEY = 'board-quota-open'
const PLAN_CARD_ORDER_KEY = 'plan-card-order'

const prefsListeners = new Set<() => void>()

function emitPrefsChange(): void {
  for (const listener of prefsListeners) listener()
}

export function readHiddenBoardQuotaKeys(): string[] {
  const stored = readJson<unknown>(BOARD_QUOTA_HIDDEN_KEY, [])
  return Array.isArray(stored) ? stored.filter((item): item is string => typeof item === 'string') : []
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

function readHiddenKeys(): string[] {
  return readHiddenBoardQuotaKeys()
}

function writeHiddenKeys(keys: string[]): void {
  writeJson(BOARD_QUOTA_HIDDEN_KEY, keys)
  emitPrefsChange()
}

function readCardOpen(): boolean {
  const stored = readJson<unknown>(BOARD_QUOTA_OPEN_KEY, true)
  return typeof stored === 'boolean' ? stored : true
}

function writeCardOpen(open: boolean): void {
  writeJson(BOARD_QUOTA_OPEN_KEY, open)
  emitPrefsChange()
}

function readCardOrder(): string[] {
  const stored = readJson<unknown>(PLAN_CARD_ORDER_KEY, [])
  return Array.isArray(stored) ? stored.filter((item): item is string => typeof item === 'string') : []
}

function useBoardQuotaPrefs(): {
  hidden: Set<string>
  open: boolean
  toggleAccount: (key: string) => void
  showAll: () => void
  toggleOpen: () => void
} {
  const [hiddenKeys, setHiddenKeys] = useState<string[]>(readHiddenKeys)
  const [open, setOpen] = useState<boolean>(readCardOpen)

  useEffect(() => {
    const sync = (): void => {
      setHiddenKeys(readHiddenKeys())
      setOpen(readCardOpen())
    }
    prefsListeners.add(sync)
    return () => {
      prefsListeners.delete(sync)
    }
  }, [])

  const hidden = useMemo(() => new Set(hiddenKeys), [hiddenKeys])

  const toggleAccount = (key: string): void => {
    toggleBoardQuotaKey(key)
  }

  const showAll = (): void => {
    clearHiddenBoardQuotaKeys()
  }

  const toggleOpen = (): void => {
    writeCardOpen(!readCardOpen())
  }

  return { hidden, open, toggleAccount, showAll, toggleOpen }
}

/**
 * Right-hand Board card displaying account plan limits with the liquid-wave tile layout
 * and a persisted per-account visibility filter.
 */
export function BoardQuotaCard() {
  const { t } = useTranslation('board')
  const now = useNow()
  const accounts = useAccountsWithLimits()
  const rawCards = useMemo(() => planCards(accounts, now), [accounts, now])
  const orderedCards = useMemo(
    () => popoverCards(rawCards, null, readCardOrder()),
    [rawCards],
  )
  const { hidden, open, toggleAccount, showAll, toggleOpen } = useBoardQuotaPrefs()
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

  const visibleCards = orderedCards.filter((card) => !hidden.has(card.key))
  const hiddenCount = orderedCards.length - visibleCards.length

  const handleRefresh = (): void => {
    if (refreshing) return
    setRefreshing(true)
    const startedAt = Date.now()
    void readPlanLimits().finally(() => {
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
          {open && hiddenCount > 0 && (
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
              data-active={filterOpen || hiddenCount > 0 ? 'true' : undefined}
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
              <div id={filterId} className="kb-quota-filter" role="region" aria-label={t('quota.filter')}>
                <div className="kb-quota-filter__head">
                  <span className="kb-quota-filter__hint">{t('quota.filterHint')}</span>
                  {hiddenCount > 0 && (
                    <button
                      type="button"
                      className="kb-quota-filter__all"
                      onClick={showAll}
                    >
                      {t('quota.showAll')}
                    </button>
                  )}
                </div>
                <div className="kb-quota-filter__list">
                  {orderedCards.map((card) => {
                    const checked = !hidden.has(card.key)
                    const plan = formatCardPlan(card)
                    return (
                      <button
                        key={card.key}
                        type="button"
                        role="checkbox"
                        aria-checked={checked}
                        className="kb-quota-filter__row"
                        data-checked={checked ? 'true' : 'false'}
                        onClick={() => toggleAccount(card.key)}
                      >
                        <span className="kb-quota-check" aria-hidden>
                          {checked && <PaneIcon icon={Tick02Icon} size={10} />}
                        </span>
                        <AgentTile agent={card.agentId} hostId={card.hostId} size={15} />
                        <span className="kb-quota-filter__name">{card.name}</span>
                        {plan && <span className="kb-quota-filter__tier">{plan}</span>}
                      </button>
                    )
                  })}
                </div>
              </div>
            )}

            {visibleCards.length === 0 ? (
              <div className="kb-quota-empty">
                <span className="kb-quota-empty__title">{t('quota.emptyFiltered')}</span>
                <span className="kb-quota-empty__hint">{t('quota.emptyFilteredHint')}</span>
                <Button variant="outline" size="xs" onClick={showAll}>
                  {t('quota.showAll')}
                </Button>
              </div>
            ) : (
              <div className="kb-quota-list">
                {visibleCards.map((card) => {
                  const hosts =
                    windowHost.kind === 'all' ? card.hostIds.map(hostName).join(' · ') : null
                  const plan = formatCardPlan(card)
                  const hasFooter = card.balances.length > 0 || Boolean(card.resets)
                  return (
                    <div key={card.key} className="kb-quota-item">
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
                  )
                })}
              </div>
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

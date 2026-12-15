import { useSortable } from '@dnd-kit/react/sortable'
import { useTranslation } from 'react-i18next'
import type { PlanLimit } from '@shared/agent-host'
import { AgentTile } from '@renderer/components/agents/agent-mark'
import { PlanPart } from '@renderer/features/session/composer/usage'
import { balanceLabel, monthDayTime, planBalance } from '@renderer/lib/format'
import type { CardResets } from '@renderer/lib/plan-readings'
import { prefersReducedMotion } from '@renderer/stores/settings'
import { useHostName, useWindowHost } from '@renderer/stores/window-host'
import { joinPlanTier, type PlanCard } from './model'

/**
 * An account's plan limits card rendered directly with the wave-fill breakdown layout
 * (no concentric ring summary or secondary hover flyout). Clicking opens the Usage page;
 * dragging reorders accounts.
 */
export function PlanLimitCard({
  card,
  index,
  sortHint,
  dragging: _dragging,
  onOpen,
}: {
  card: PlanCard
  index: number
  sortHint?: string
  dragging: boolean
  onOpen: () => void
}) {
  const { ref, isDragging } = useSortable({
    id: card.key,
    index,
    disabled: !sortHint,
    transition: prefersReducedMotion() ? null : undefined,
  })
  const hostName = useHostName()
  // With every host shown, which of them the account is on.
  const hosts = useWindowHost().kind === 'all' ? card.hostIds.map(hostName).join(' · ') : null
  const rawPlan = card.account?.label ? joinPlanTier(card.account.label, card.account.tier) : null
  const plan = rawPlan && rawPlan !== card.name ? rawPlan : card.tier
  const hasFooter = card.balances.length > 0 || Boolean(card.resets)

  return (
    <button
      ref={ref}
      type="button"
      aria-describedby={sortHint}
      aria-keyshortcuts={sortHint && 'Alt+ArrowUp Alt+ArrowDown Alt+ArrowLeft Alt+ArrowRight'}
      data-sortable={sortHint ? '' : undefined}
      data-dragging={isDragging ? '' : undefined}
      onClick={onOpen}
      className="kettu-plan-card min-w-0 w-full rounded-tile outline-none select-none"
    >
      <div className="mb-2 flex w-full flex-col gap-0.5">
        <div className="flex min-w-0 items-center justify-between gap-2">
          <span className="flex min-w-0 items-center gap-1.5">
            <AgentTile agent={card.agentId} hostId={card.hostId} size={18} />
            <span className="min-w-0 truncate text-small font-semibold text-primary">
              {card.name}
            </span>
          </span>
          {plan ? (
            <span className="kettu-ctx__tier">{plan}</span>
          ) : (
            hosts && (
              <span className="min-w-0 shrink truncate text-hint text-tertiary">{hosts}</span>
            )
          )}
        </div>
        {plan && hosts && (
          <span className="min-w-0 truncate text-hint text-tertiary">{hosts}</span>
        )}
      </div>
      {card.limits.length > 0 && (
        <div className="w-full">
          <PlanPart limits={card.limits} account={card.account} showHeader={false} />
        </div>
      )}
      {hasFooter && <HoverFooter balances={card.balances} resets={card.resets} />}
    </button>
  )
}

/**
 * 侧边栏单账号套餐限额悬浮详情内容：展示账号头、套餐档位/主机、水波纹分组限额及底部余额与重置次数。
 * 供 `PlanRing`（底栏用量环悬浮）复用。
 */
export function PlanLimitCardDetails({
  card,
  holding,
}: {
  card: PlanCard
  holding?: PlanLimit[]
}) {
  const hostName = useHostName()
  const hosts = useWindowHost().kind === 'all' ? card.hostIds.map(hostName).join(' · ') : null
  const plan = card.account?.label ? joinPlanTier(card.account.label, card.account.tier) : null
  const hasLimits = card.limits.length > 0
  const hasFooter = card.balances.length > 0 || Boolean(card.resets)
  return (
    <>
      <div className={hasLimits ? 'mb-2.5 flex flex-col gap-0.5' : 'flex flex-col gap-0.5'}>
        <div className="flex min-w-0 items-center justify-between gap-2">
          <span className="flex min-w-0 items-center gap-1.5">
            <AgentTile agent={card.agentId} hostId={card.hostId} size={18} />
            <span className="min-w-0 truncate text-small font-semibold text-primary">
              {card.agentName}
            </span>
          </span>
          {plan ? (
            <span className="kettu-ctx__tier">{plan}</span>
          ) : (
            hosts && (
              <span className="min-w-0 shrink truncate text-hint text-tertiary">{hosts}</span>
            )
          )}
        </div>
        {plan && hosts && <span className="min-w-0 truncate text-hint text-tertiary">{hosts}</span>}
      </div>
      {hasLimits && (
        <PlanPart limits={card.limits} holding={holding} account={card.account} showHeader={false} />
      )}
      {hasFooter && <HoverFooter balances={card.balances} resets={card.resets} />}
    </>
  )
}

/** 卡片底部紧凑脚注：展示积分/额度余额与重置次数，对齐 L1 精修排版。 */
function HoverFooter({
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

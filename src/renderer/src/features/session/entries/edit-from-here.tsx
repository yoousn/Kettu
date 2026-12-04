import { useState, type ReactNode } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { canEditAt, lastSwitchAt, turnsFrom, usedAtEnd } from '@shared/rewind'
import { diffPathOf, toolContentItems, type ThreadState, type ToolEntry } from '@shared/thread'
import { editFromMessage } from '@renderer/app/actions'
import { toast } from '@renderer/components/ui/toast'
import { Popover, PopoverContent } from '@renderer/components/ui/popover'
import { errorMessage } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { agentsOn, useAgentsStore } from '@renderer/stores/agents'
import { hostOfSession, sessionArchived, useSessionsStore } from '@renderer/stores/sessions'
import { useThreadsStore } from '@renderer/stores/threads'
import { EditConfirm, type EditFacts, type RewindFilesChoice } from './edit-confirm'

// Where each entry is in the thread, once per order of a thread.
const places = new WeakMap<readonly string[], Map<string, number>>()

function placeOf(state: ThreadState): Map<string, number> {
  let at = places.get(state.order)
  if (!at) {
    at = new Map(state.order.map((id, i) => [id, i]))
    places.set(state.order, at)
  }
  return at
}

/**
 * Whether a sent message can be edited from: any message the user sent anywhere in the session,
 * including across agent switches, steered messages, or legacy sessions (falling back to handover).
 */
export function useEditable(sessionId: string, entryId: string): boolean {
  const view = useThreadsStore(
    useShallow((s) => {
      const session = s.replicas[sessionId]?.state?.session
      return session
        ? {
            agentId: session.agentId,
            projectPath: session.projectPath,
            ok:
              session.origin !== 'subagent' &&
              session.origin !== 'bot_work' &&
              session.status !== 'starting',
          }
        : null
    }),
  )
  const capable = useAgentsStore((s) =>
    view
      ? agentsOn(s, hostOfSession(view)).byId[view.agentId]?.capabilities.rewind === true
      : false,
  )
  const archived = useSessionsStore((s) => sessionArchived(s.byId, sessionId))
  const editable = useThreadsStore((s) => {
    const state = s.replicas[sessionId]?.state
    if (!state) return false
    const at = placeOf(state).get(entryId)
    return at !== undefined && canEditAt(state, at)
  })
  return !!view?.ok && capable && !archived && editable
}

const FILE_KINDS = new Set<ToolEntry['toolKind']>(['edit', 'delete', 'move'])

export function editFacts(state: ThreadState, entryId: string): EditFacts | null {
  const { session } = state
  const agent = agentsOn(useAgentsStore.getState(), hostOfSession(session)).byId[session.agentId]
  const at = state.order.indexOf(entryId)
  if (at < 0) return null
  const files = new Set<string>()
  let commands = false
  for (const id of state.order.slice(at)) {
    const entry = state.byId[id]
    if (entry?.kind !== 'tool') continue
    if (entry.toolKind === 'execute') commands = true
    if (!FILE_KINDS.has(entry.toolKind) || entry.status !== 'completed') continue
    for (const location of entry.locations) files.add(location.path)
    for (const content of toolContentItems(entry)) {
      const path = diffPathOf(content)
      if (path !== null) files.add(path)
    }
  }
  const { status, background } = session
  const switchAt = lastSwitchAt(state)
  return {
    turns: turnsFrom(state, at),
    files: files.size,
    filesBack:
      agent?.capabilities.rewindFiles === true &&
      !session.noRewind &&
      (switchAt < 0 || at > switchAt) &&
      state.byId[entryId]?.kind === 'user' &&
      !state.byId[entryId].steered,
    commands,
    running: status === 'running' || status === 'awaiting_permission',
    tasks: background?.filter((task) => task.status === 'running').length ?? 0,
    kept: usedAtEnd({ order: state.order.slice(0, at), byId: state.byId }),
  }
}

/** Only the last message, whose turn changed no files and ran nothing, goes back unasked. */
const asks = (facts: EditFacts): boolean =>
  facts.turns > 1 || facts.files > 0 || facts.commands || facts.running || facts.tasks > 0

async function edit(
  sessionId: string,
  entryId: string,
  files?: RewindFilesChoice,
): Promise<void> {
  try {
    const result = await editFromMessage(sessionId, entryId, files)
    if (result.filesWarning) {
      toast(i18n.t('session:editFrom.filesWarning', { warning: result.filesWarning }), undefined, {
        tone: 'warning',
      })
    } else if (result.filesReverted) {
      toast(i18n.t('session:editFrom.filesReverted'))
    }
  } catch (error) {
    toast(i18n.t('session:editFrom.failed', { error: errorMessage(error) }), undefined, {
      tone: 'warning',
    })
  }
}

/**
 * Edit from a message: `start` goes back at once when nothing needs saying, and otherwise opens
 * the confirmation under `anchor`; `popover` is where it shows.
 */
export function useEditFrom(
  sessionId: string,
  entryId: string,
): { start: (anchor: Element | null) => void; open: boolean; popover: ReactNode } {
  const [asking, setAsking] = useState<{ anchor: Element; facts: EditFacts } | null>(null)
  const start = (anchor: Element | null) => {
    const state = useThreadsStore.getState().replicas[sessionId]?.state
    const facts = state ? editFacts(state, entryId) : null
    if (!facts) return
    if (!asks(facts) || !anchor) {
      void edit(sessionId, entryId)
      return
    }
    setAsking({ anchor, facts })
  }
  const popover = (
    <Popover open={asking !== null} onOpenChange={(open) => !open && setAsking(null)}>
      {asking && (
        <PopoverContent
          anchor={asking.anchor}
          side="bottom"
          align="end"
          sideOffset={6}
          className="kettu-pop kettu-edit-pop"
        >
          <EditConfirm
            sessionId={sessionId}
            facts={asking.facts}
            onCancel={() => setAsking(null)}
            onEdit={(files) => {
              setAsking(null)
              void edit(sessionId, entryId, files)
            }}
          />
        </PopoverContent>
      )}
    </Popover>
  )
  return { start, open: asking !== null, popover }
}

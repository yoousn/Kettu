import { describe, expect, it } from 'vitest'
import type { SlashCommand } from '@shared/thread'
import { findChips } from './chips'
import {
  activeSlashItems,
  findExclusiveCommand,
  normalizeExclusiveCommand,
  shouldSendOnExactSlashEnter,
  slashPopoverAt,
} from './slash'
import { startsWord } from './trigger'

const COMMANDS: SlashCommand[] = [
  { name: 'btw', description: 'Side chat', source: { kind: 'kettu' } },
  { name: 'goal', description: 'Run until goal completes' },
  { name: 'compact', description: 'Compact conversation' },
  { name: 'plan', description: 'Plan carefully before executing' },
  { name: 'grill-me', description: 'Interactive plan interview' },
  { name: 'code-review', description: 'Review diff', kind: 'skill' },
]

describe('inline exclusive slash commands (Case B)', () => {
  it('hoists exclusive slash commands typed after text, quotes, or CJK without spaces', () => {
    expect(normalizeExclusiveCommand('帮我看下这个 /goal', COMMANDS)).toBe('/goal 帮我看下这个')
    expect(normalizeExclusiveCommand('等/plan', COMMANDS)).toBe('/plan 等')
    expect(normalizeExclusiveCommand('帮我看图 /plan 修这个按钮', COMMANDS)).toBe(
      '/plan 帮我看图 修这个按钮',
    )
    expect(normalizeExclusiveCommand('  /compact  ', COMMANDS)).toBe('/compact')
    expect(normalizeExclusiveCommand('第一行\n/goal\n第二行', COMMANDS)).toBe(
      '/goal 第一行\n第二行',
    )
    expect(normalizeExclusiveCommand('> quoted passage\n\nmy comment\n\n/plan 修一下', COMMANDS)).toBe(
      '/plan\n\n> quoted passage\n\nmy comment\n\n修一下',
    )
    expect(normalizeExclusiveCommand('看下 /grill-me 这个架构', COMMANDS)).toBe(
      '/grill-me 看下 这个架构',
    )
    expect(normalizeExclusiveCommand('帮我看下 /btw 这是啥', COMMANDS, [])).toBe(
      '/btw 帮我看下 这是啥',
    )
  })

  it('never misclassifies URLs, paths, code blocks, skills, or partial command prefixes', () => {
    expect(normalizeExclusiveCommand('看 https://example.com/plan', COMMANDS)).toBe(
      '看 https://example.com/plan',
    )
    expect(normalizeExclusiveCommand('修改 src/plan/index.ts', COMMANDS)).toBe(
      '修改 src/plan/index.ts',
    )
    expect(normalizeExclusiveCommand('不要运行 `/plan` 命令', COMMANDS)).toBe(
      '不要运行 `/plan` 命令',
    )
    expect(normalizeExclusiveCommand('```\n/goal test\n```', COMMANDS)).toBe('```\n/goal test\n```')
    expect(normalizeExclusiveCommand('help /planning now', COMMANDS)).toBe('help /planning now')
    expect(normalizeExclusiveCommand('请用 /code-review 审一下', COMMANDS)).toBe(
      '请用 /code-review 审一下',
    )
    // /btw is excluded by default so main agent prompts do not hoist /btw
    expect(normalizeExclusiveCommand('帮我看下 /btw 这是啥', COMMANDS)).toBe('帮我看下 /btw 这是啥')
  })

  it('passes unmodified Enter through to send on exact exclusive command with text/attachments or /compact', () => {
    const goal = COMMANDS.find((c) => c.name === 'goal')!
    const plan = COMMANDS.find((c) => c.name === 'plan')!
    const compact = COMMANDS.find((c) => c.name === 'compact')!
    const skill = COMMANDS.find((c) => c.name === 'code-review')!

    expect(
      shouldSendOnExactSlashEnter({
        sendKey: 'enter',
        text: '帮我修一下 /goal',
        slash: { start: 6, query: 'goal' },
        command: goal,
        hasAttachments: false,
      }),
    ).toBe(true)

    expect(
      shouldSendOnExactSlashEnter({
        sendKey: 'enter',
        text: '/plan',
        slash: { start: 0, query: 'plan' },
        command: plan,
        hasAttachments: true,
      }),
    ).toBe(true)

    expect(
      shouldSendOnExactSlashEnter({
        sendKey: 'enter',
        text: '/compact',
        slash: { start: 0, query: 'compact' },
        command: compact,
        hasAttachments: false,
      }),
    ).toBe(true)

    // Partial match still autocompletes first
    expect(
      shouldSendOnExactSlashEnter({
        sendKey: 'enter',
        text: '帮我修一下 /go',
        slash: { start: 6, query: 'go' },
        command: goal,
        hasAttachments: false,
      }),
    ).toBe(false)

    // Bare /plan with no text or attachments still inserts space so user can type instructions
    expect(
      shouldSendOnExactSlashEnter({
        sendKey: 'enter',
        text: '/plan',
        slash: { start: 0, query: 'plan' },
        command: plan,
        hasAttachments: false,
      }),
    ).toBe(false)

    // Mod+Enter send mode never sends on bare Enter
    expect(
      shouldSendOnExactSlashEnter({
        sendKey: 'mod-enter',
        text: '帮我修一下 /goal',
        slash: { start: 6, query: 'goal' },
        command: goal,
        hasAttachments: false,
      }),
    ).toBe(false)

    // Stackable skills still insert inline on Enter
    expect(
      shouldSendOnExactSlashEnter({
        sendKey: 'enter',
        text: '帮我看下 /code-review',
        slash: { start: 5, query: 'code-review' },
        command: skill,
        hasAttachments: false,
      }),
    ).toBe(false)
  })

  it('does not reopen slash popover at the trailing space of a mid-text exact command', () => {
    const text = '帮我看看 /goal 修一下'
    const caretAfterGoal = '帮我看看 /goal'.length
    expect(slashPopoverAt(text, caretAfterGoal, COMMANDS)).toBeNull()
  })

  it('triggers slash right after inline quote tokens without breaking paths', () => {
    const quoted = '[[quote:q1]]/plan'
    expect(startsWord(quoted, '[[quote:q1]]'.length)).toBe(true)
    expect(findExclusiveCommand(quoted, ['plan'])).toEqual({
      from: '[[quote:q1]]'.length,
      to: quoted.length,
      name: 'plan',
    })
    expect(startsWord('arr[0]/2', 6)).toBe(false)
    expect(startsWord('src/plan', 3)).toBe(false)
  })

  it('highlights inline exclusive commands in activeSlashItems and findChips', () => {
    const text = '帮我看下 /plan 再用 /code-review'
    const active = activeSlashItems(text, COMMANDS)
    expect(active.command?.name).toBe('plan')
    expect(active.skills.map((s) => s.name)).toEqual(['code-review'])

    const chips = findChips(text, {
      commands: ['plan', 'goal'],
      skills: ['code-review'],
      resolve: () => null,
    })
    expect(chips.find((c) => c.kind === 'command')).toMatchObject({
      kind: 'command',
      name: 'plan',
    })
  })
})

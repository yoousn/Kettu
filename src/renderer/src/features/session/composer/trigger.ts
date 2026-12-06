/**
 * Whether a sign typed at `at` starts a word the composer reacts to: at the start, after a space,
 * after text that has no spaces such as Chinese, or immediately after an inline quote token
 * (`[[quote:<id>]]`). Not after an ASCII character, so `a@b` and `a/b` stay text.
 */
export function startsWord(text: string, at: number): boolean {
  if (at === 0) return true
  const before = text.charCodeAt(at - 1)
  if (/\s/.test(text[at - 1]!) || before > 0x7f) return true
  return text.endsWith(']]', at) && /\[\[quote:[A-Za-z0-9_-]+\]\]$/.test(text.slice(0, at))
}

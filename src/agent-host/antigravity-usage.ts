// Google Antigravity's plan limits, read with the user's own `agy`. agy 1.5.22+ exposes a
// standalone `agy usage --json` subcommand; older versions fall back to print mode
// `agy -p "/usage" --output-format json` (see vendor-usage/antigravity.ts). Signed out, older agy
// print mode opens a browser to sign in while `agy usage --json` prints a sign-in error, so any
// auth prompt aborts the process immediately and surfaces `auth_required`.

import { mkdir, open, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { LimitsErrorAction } from '@shared/agent-host'
import type { Platform } from '@shared/platform'
import { runProgram, type ProgramOptions, type ProgramRun } from './adapter-install'
import {
  antigravityTokenFile,
  antigravityUsageProbeHome,
  isAgyExplicitAuthRejection,
  isAgyTokenRefreshFailure,
  isAgyTransientNetworkError,
  writeAgyTokenFile,
} from './antigravity-token'
import { AgentRequestError } from './connection'
import { findCommand, getEnv, isExecutableFile, type Env } from './find-command'
import { t } from './i18n'
import { AGY_CLI } from './installed-cli'
import { withHome } from './shell-env'
import type { VendorUsage } from './vendor-usage/common'
import {
  ANTIGRAVITY_USAGE_SUBCOMMAND_VERSION,
  antigravityAuthStateFile,
  parseAntigravityUsage,
  replyError,
} from './vendor-usage/antigravity'
import { versionAtLeast } from './versions'

/** Lines agy prints when signed out (`-p` browser flow or `agy usage --json` error). */
const SIGN_IN_PROMPT = /Authentication required|Please sign in to view account usage/i

/** Errors older agy builds emit when the standalone `usage` subcommand or `--json` is missing. */
const UNSUPPORTED_USAGE_SUBCOMMAND =
  /unexpected argument\s+["']?usage["']?|unknown (?:sub)?command|unknown flag|flags? provided but not defined|unrecognized (?:sub)?command|unrecognized (?:option|flag)/i

const USAGE_SUBCOMMAND_ARGS = ['usage', '--json'] as const
const PRINT_USAGE_ARGS = ['-p', '/usage', '--output-format', 'json'] as const

/**
 * agy spawns a detached `--bg-updater` every 15 minutes, which flashes a terminal window on
 * Windows when it checks `--version`. agy checks this variable for the exact value `'true'`
 * (not `'1'`), so silent background polls always disable it.
 */
const DISABLE_AUTO_UPDATE = 'AGY_CLI_DISABLE_AUTO_UPDATE'

function pollEnv(env: Env, platform: Platform): Env {
  const next: Record<string, string | undefined> = {}
  for (const [key, value] of Object.entries(env)) {
    if (platform === 'win32' && key.toUpperCase() === DISABLE_AUTO_UPDATE) continue
    next[key] = value
  }
  next[DISABLE_AUTO_UPDATE] = 'true'
  return next
}

export interface AntigravityUsageDeps {
  /** The agent's name, for user-facing errors. */
  name: string
  /** The user's `agy` executable. */
  program: string
  /** Arguments placed before usage/print flags (never ACP-only flags like `--gemini-dir`). */
  args: readonly string[]
  /** The agent's sanitized launch environment. */
  env: Env
  /** A folder of Kettu's own, so no project of the user's is involved. */
  cwd: string
  platform: Platform
  timeoutMs: number
  /** Detected `agy` CLI version, when known; versions below 1.5.22 skip `agy usage --json`. */
  version?: string | null
  /**
   * 独立文件 Token 账号的根目录。传入后会在不含 `conversations/` 的专用探针目录内执行
   * `agy usage --json`，避免与活跃会话争抢目录触发上游 antigravity-cli#1884。
   */
  isolatedTokenHome?: string | null
  /**
   * 默认账号专用的无 `conversations/` 隔离探针 HOME 目录（放在 Kettu 数据目录下）。
   * 传入后，默认账号即使有活跃会话或后台任务也能在不触碰真实 `conversations/` 的前提下
   * 通过系统钥匙串（或默认目录中的本地 Token 文件）实时读取最新配额。
   */
  defaultProbeHome?: string | null
  /** 默认账号真实 HOME 目录，用于同步 `auth-state.json` 及可选本地 Token 文件到探针目录。 */
  defaultSourceHome?: string | null
  /** Runs the program; tests pass their own stub. */
  run?: (options: ProgramOptions) => Promise<ProgramRun>
  /** Checks whether a candidate executable exists on disk; tests pass their own stub. */
  isExecutable?: (file: string) => Promise<boolean>
}

/**
 * Resolves a bare command or extensionless Windows path via PATH, PATHEXT, and Antigravity's
 * standard installer folders so `runProgram` receives the real executable (including `.cmd` shims).
 */
async function resolveProgram(deps: AntigravityUsageDeps): Promise<string> {
  const { program, platform, env } = deps
  const p = platform === 'win32' ? path.win32 : path.posix
  if (p.isAbsolute(program) && (platform !== 'win32' || p.extname(program) !== '')) {
    return program
  }
  const isExecutable = deps.isExecutable ?? ((file: string) => isExecutableFile(file, platform))
  const found = await findCommand(program, { platform, env, isExecutable })
  if (found) return found
  const isBareAgy =
    platform === 'win32' ? program.toLowerCase() === AGY_CLI.command : program === AGY_CLI.command
  if (isBareAgy) {
    for (const candidate of AGY_CLI.installedAt?.(env, platform) ?? []) {
      const installed = await findCommand(candidate, { platform, env, isExecutable })
      if (installed) return installed
    }
  }
  return program
}

function shouldPreferUsageSubcommand(version?: string | null): boolean {
  if (version && !versionAtLeast(version, ANTIGRAVITY_USAGE_SUBCOMMAND_VERSION)) return false
  return true
}

/** `auth_required` 错误携带的 Antigravity 凭据判定分级：`confirmed` 为确凿凭据失效，`prompt` 仅为登录提示。 */
export type AntigravityAuthFailureKind = 'confirmed' | 'prompt'

const MAX_CLI_LOG_TAIL_BYTES = 32 * 1024
const CLI_LOG_LOOKBACK_MS = 2_000
const MAX_VERIFICATION_URL_LENGTH = 2_048
const GOOGLE_VALIDATION_LEARN_MORE_FALLBACK = 'https://support.google.com/accounts?p=al_alert'
const AGY_ACCOUNT_VERIFICATION_RE = /\bVALIDATION_REQUIRED\b|verify\s+your\s+account/i
const AGY_LOG_VERIFICATION_HINT_RE =
  /eligibility\s+check\s+failed|not\s+eligible|permission_denied|\b403\b/i
const VALIDATION_URL_JSON_RE = /"validation_url"\s*:\s*("(?:\\.|[^"\\])*")/g
const VALIDATION_LEARN_MORE_JSON_RE = /"validation_learn_more_url"\s*:\s*("(?:\\.|[^"\\])*")/g
const ALLOWED_VERIFICATION_HOSTS = new Set(['accounts.google.com', 'myaccount.google.com'])
const ALLOWED_LEARN_MORE_HOSTS = new Set([
  'support.google.com',
  'accounts.google.com',
  'myaccount.google.com',
  'developers.google.com',
])

/** Error thrown when reading Antigravity plan limits fails with optional structured recovery data. */
export class AntigravityLimitsError extends Error {
  constructor(
    message: string,
    readonly action?: LimitsErrorAction,
    options?: ErrorOptions,
  ) {
    super(message, options)
    this.name = 'AntigravityLimitsError'
  }
}

/** Reads structured recovery details attached to an `AntigravityLimitsError`, if any. */
export function antigravityLimitsErrorAction(error: unknown): LimitsErrorAction | null {
  return error instanceof AntigravityLimitsError ? (error.action ?? null) : null
}

/** Whether `text` indicates Google requires account verification before Antigravity access. */
export function isAgyAccountVerificationError(text: string): boolean {
  return AGY_ACCOUNT_VERIFICATION_RE.test(text)
}

function sanitizeGoogleUrl(
  raw: string | null,
  allowedHosts: ReadonlySet<string>,
): string | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > MAX_VERIFICATION_URL_LENGTH || /[\r\n\t\0]/.test(trimmed)) {
    return undefined
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return undefined
  }
  if (parsed.protocol !== 'https:') return undefined
  if (parsed.username !== '' || parsed.password !== '') return undefined
  if (!allowedHosts.has(parsed.hostname.toLowerCase())) return undefined
  return parsed.href
}

function lastJsonStringMatch(text: string, pattern: RegExp): string | null {
  pattern.lastIndex = 0
  let lastRaw: string | null = null
  let match: RegExpExecArray | null
  while ((match = pattern.exec(text)) !== null) {
    if (match[1]) lastRaw = match[1]
  }
  if (!lastRaw) return null
  try {
    const decoded: unknown = JSON.parse(lastRaw)
    return typeof decoded === 'string' ? decoded : null
  } catch {
    return null
  }
}

/**
 * Parses Google's `VALIDATION_REQUIRED` account verification challenge and trusted Google URLs
 * from `agy` output or CLI logs. Rejects non-HTTPS or non-Google URLs.
 */
export function parseAgyAccountVerification(text: string): LimitsErrorAction | null {
  if (!isAgyAccountVerificationError(text)) return null
  const url = sanitizeGoogleUrl(
    lastJsonStringMatch(text, VALIDATION_URL_JSON_RE),
    ALLOWED_VERIFICATION_HOSTS,
  )
  const learnMoreUrl = sanitizeGoogleUrl(
    lastJsonStringMatch(text, VALIDATION_LEARN_MORE_JSON_RE),
    ALLOWED_LEARN_MORE_HOSTS,
  )
  return {
    kind: 'verify-account',
    ...(url ? { url } : {}),
    ...(learnMoreUrl ? { learnMoreUrl } : {}),
  }
}

/** 从 `AgentRequestError` 读取 Antigravity 凭据失效确认分级，供上层区分真实登出与可疑瞬态提示。 */
export function antigravityAuthFailureKind(error: unknown): AntigravityAuthFailureKind | null {
  if (!(error instanceof AgentRequestError) || error.kind !== 'auth_required') return null
  const data = error.data
  if (!data || typeof data !== 'object') return null
  const kind = (data as { antigravityAuth?: unknown }).antigravityAuth
  return kind === 'confirmed' || kind === 'prompt' ? kind : null
}

function cliErrorLine(output: string): string | null {
  for (const raw of output.split(/\r?\n/)) {
    const match = /^error:\s*(.+)$/i.exec(raw.trim())
    if (match?.[1]) return match[1].trim()
  }
  return null
}

function verificationErrorDetail(output: string): string {
  const cliError = cliErrorLine(output)
  if (cliError) return cliError.slice(0, 240)
  for (const raw of output.split(/\r?\n/)) {
    const trimmed = raw.trim()
    if (trimmed && isAgyAccountVerificationError(trimmed)) return trimmed.slice(0, 240)
  }
  return 'Verify your account to continue.'
}

function refreshFailureDetail(output: string): string {
  const cliError = cliErrorLine(output)
  if (cliError && isAgyTokenRefreshFailure(cliError)) return cliError.slice(0, 180)
  for (const raw of output.split(/\r?\n/)) {
    const trimmed = raw.trim()
    if (trimmed && isAgyTokenRefreshFailure(trimmed)) return trimmed.slice(0, 180)
  }
  return cliError ? cliError.slice(0, 180) : 'invalid_grant'
}

function transientErrorDetail(output: string): string {
  for (const raw of output.split(/\r?\n/)) {
    const trimmed = raw.trim()
    if (trimmed && isAgyTransientNetworkError(trimmed)) return trimmed.slice(0, 180)
  }
  const cliError = cliErrorLine(output)
  return cliError ? cliError.slice(0, 180) : 'network error'
}

async function readTailText(file: string, size: number): Promise<string> {
  if (size <= MAX_CLI_LOG_TAIL_BYTES) return readFile(file, 'utf8')
  const handle = await open(file, 'r')
  try {
    const buffer = Buffer.allocUnsafe(MAX_CLI_LOG_TAIL_BYTES)
    const { bytesRead } = await handle.read(
      buffer,
      0,
      MAX_CLI_LOG_TAIL_BYTES,
      Math.max(0, size - MAX_CLI_LOG_TAIL_BYTES),
    )
    return buffer.subarray(0, bytesRead).toString('utf8')
  } finally {
    await handle.close().catch(() => {})
  }
}

async function readRecentAgyCliLogs(
  home: string | null,
  platform: Platform,
  sinceMs: number,
): Promise<string[]> {
  if (!home) return []
  const p = platform === 'win32' ? path.win32 : path.posix
  const logDir = p.join(home, '.gemini', 'antigravity-cli', 'log')
  let entries: string[]
  try {
    entries = await readdir(logDir)
  } catch {
    return []
  }
  const candidates = entries
    .filter((name) => name.startsWith('cli-') && name.endsWith('.log'))
    .sort((a, b) => b.localeCompare(a))
    .slice(0, 3)
  const tails: string[] = []
  for (const name of candidates) {
    const file = p.join(logDir, name)
    const info = await stat(file).catch(() => null)
    if (!info || !info.isFile() || info.size <= 0) continue
    if (info.mtimeMs < sinceMs - CLI_LOG_LOOKBACK_MS) continue
    const text = await readTailText(file, info.size).catch(() => null)
    if (text) tails.push(text)
  }
  return tails
}

/**
 * `agy usage --json` 遇 OAuth 刷新超时/网络抖动时会将 `keyringAuth: timed out`、`TLS handshake timeout`
 * 等详情写入本次 `cli-*.log` 并在标准输出仅打印登录提示；这里只读检查本次调用刚生成的最新日志，
 * 若确认为瞬态网络错误且不含明确凭据失效，则提取瞬态错误摘要，避免误判为已登出。
 */
async function recentAgyCliLogTransientError(
  home: string | null,
  platform: Platform,
  sinceMs: number,
): Promise<string | null> {
  for (const text of await readRecentAgyCliLogs(home, platform, sinceMs)) {
    if (isAgyExplicitAuthRejection(text)) return null
    if (isAgyTransientNetworkError(text)) return transientErrorDetail(text)
  }
  return null
}

async function recentAgyCliLogVerificationAction(
  home: string | null,
  platform: Platform,
  sinceMs: number,
): Promise<LimitsErrorAction | null> {
  let fallback: LimitsErrorAction | null = null
  for (const text of await readRecentAgyCliLogs(home, platform, sinceMs)) {
    const parsed = parseAgyAccountVerification(text)
    if (!parsed) continue
    if (parsed.url) return parsed
    fallback ??= parsed
  }
  return fallback
}

async function resolveAgyLimitsErrorAction(
  errorText: string,
  fullOutput: string,
  home: string | null,
  platform: Platform,
  sinceMs: number,
): Promise<LimitsErrorAction | null> {
  const inline = parseAgyAccountVerification(errorText) ?? parseAgyAccountVerification(fullOutput)
  const shouldCheckLog =
    inline !== null ||
    AGY_LOG_VERIFICATION_HINT_RE.test(errorText) ||
    AGY_LOG_VERIFICATION_HINT_RE.test(fullOutput)
  const fromLog = shouldCheckLog
    ? await recentAgyCliLogVerificationAction(home, platform, sinceMs)
    : null
  if (!inline && !fromLog) return null
  const url = fromLog?.url ?? inline?.url
  const learnMoreUrl =
    fromLog?.learnMoreUrl ?? inline?.learnMoreUrl ?? GOOGLE_VALIDATION_LEARN_MORE_FALLBACK
  return {
    kind: 'verify-account',
    ...(url ? { url } : {}),
    ...(learnMoreUrl ? { learnMoreUrl } : {}),
  }
}

type UsageAttempt =
  | {
      ok: true
      payload: unknown
      effectiveHome: string | null
      startedAt: number
      outputText: string
    }
  | { ok: false; fallback: true }

async function runUsageInvocation(
  deps: AntigravityUsageDeps,
  program: string,
  env: Env,
  invocationArgs: readonly string[],
  allowSubcommandFallback: boolean,
): Promise<UsageAttempt> {
  const startedAt = Date.now()
  const effectiveHome =
    getEnv(env, deps.platform === 'win32' ? 'USERPROFILE' : 'HOME', deps.platform) ?? null
  const abort = new AbortController()
  let signIn = false
  const run = await (deps.run ?? runProgram)({
    program,
    args: [...deps.args, ...invocationArgs],
    cwd: deps.cwd,
    env,
    platform: deps.platform,
    timeoutMs: deps.timeoutMs,
    signal: abort.signal,
    onOutput: (text) => {
      if (signIn || !SIGN_IN_PROMPT.test(text)) return
      signIn = true
      abort.abort()
    },
  })
  const outputText = run.output.toString()
  if (isAgyTokenRefreshFailure(outputText)) {
    throw new AgentRequestError(
      'auth_required',
      t('agent.antigravityTokenRefreshFailed', {
        agent: deps.name,
        detail: refreshFailureDetail(outputText),
      }),
      null,
      { antigravityAuth: 'confirmed' },
    )
  }
  if (isAgyExplicitAuthRejection(outputText) && !isAgyAccountVerificationError(outputText)) {
    throw new AgentRequestError(
      'auth_required',
      t('agent.antigravitySignedOut', { agent: deps.name }),
      null,
      { antigravityAuth: 'confirmed' },
    )
  }
  if (isAgyTransientNetworkError(outputText)) {
    throw new Error(
      t('agent.antigravityLimitsFailed', {
        agent: deps.name,
        error: transientErrorDetail(outputText),
      }),
    )
  }
  if (signIn || SIGN_IN_PROMPT.test(outputText)) {
    const logTransient = await recentAgyCliLogTransientError(
      effectiveHome,
      deps.platform,
      startedAt,
    )
    if (logTransient !== null) {
      throw new Error(t('agent.antigravityLimitsFailed', { agent: deps.name, error: logTransient }))
    }
    throw new AgentRequestError(
      'auth_required',
      t('agent.antigravitySignedOut', { agent: deps.name }),
      null,
      { antigravityAuth: 'prompt' },
    )
  }
  if (run.timedOut) {
    throw new Error(
      t('agent.antigravity.noAnswer', { command: 'usage', seconds: deps.timeoutMs / 1000 }),
    )
  }
  if (run.error) throw new Error(t('agent.program.notStarted', { name: 'agy', error: run.error }))
  try {
    return {
      ok: true,
      payload: JSON.parse(run.stdout) as unknown,
      effectiveHome,
      startedAt,
      outputText,
    }
  } catch {
    if (allowSubcommandFallback && UNSUPPORTED_USAGE_SUBCOMMAND.test(outputText)) {
      return { ok: false, fallback: true }
    }
    const cliError = cliErrorLine(outputText)
    if (cliError) {
      const action = await resolveAgyLimitsErrorAction(
        cliError,
        outputText,
        effectiveHome,
        deps.platform,
        startedAt,
      )
      throw new AntigravityLimitsError(
        t('agent.antigravityLimitsFailed', { agent: deps.name, error: cliError }),
        action ?? undefined,
      )
    }
    if (isAgyAccountVerificationError(outputText)) {
      const detail = verificationErrorDetail(outputText)
      const action = await resolveAgyLimitsErrorAction(
        detail,
        outputText,
        effectiveHome,
        deps.platform,
        startedAt,
      )
      throw new AntigravityLimitsError(
        t('agent.antigravityLimitsFailed', { agent: deps.name, error: detail }),
        action ?? undefined,
      )
    }
    throw new Error(t('agent.antigravity.noJson', { command: 'usage', code: String(run.code) }))
  }
}

const MAX_PROBE_LOG_FILES = 6

/** 清理探针目录中过旧的 `cli-*.log` 文件，避免高频刷新导致日志文件无限增长。 */
async function pruneProbeLogs(probeCliDir: string, platform: Platform): Promise<void> {
  const p = platform === 'win32' ? path.win32 : path.posix
  const logDir = p.join(probeCliDir, 'log')
  const entries = await readdir(logDir).catch(() => [])
  const logs = entries.filter((name) => name.endsWith('.log'))
  if (logs.length <= MAX_PROBE_LOG_FILES) return
  const withTime = await Promise.all(
    logs.map(async (name) => {
      const full = p.join(logDir, name)
      const info = await stat(full).catch(() => null)
      return { full, mtimeMs: info?.mtimeMs ?? 0 }
    }),
  )
  withTime.sort((a, b) => b.mtimeMs - a.mtimeMs)
  await Promise.all(
    withTime
      .slice(MAX_PROBE_LOG_FILES)
      .map((item) => rm(item.full, { force: true }).catch(() => {})),
  )
}

/**
 * 为 Antigravity 账号准备不含 `conversations/` 的隔离探针 HOME 目录：
 * - 独立文件 Token 账号：要求源目录存在本地 OAuth Token 文件，拷贝到探针目录并在刷新后原子回写；
 * - 默认账号（`defaultProbeHome`）：兼容系统钥匙串与默认目录本地 Token 文件，不触碰真实会话目录，
 *   彻底规避上游 antigravity-cli#1884 启动恢复冲突，使活跃/后台会话期间也可实时刷新配额。
 */
async function withIsolatedProbeHome<T>(
  deps: AntigravityUsageDeps,
  baseEnv: Env,
  runWithEnv: (env: Env) => Promise<T>,
): Promise<T> {
  const ownHome = deps.isolatedTokenHome
  const defaultProbeHome = ownHome ? null : (deps.defaultProbeHome ?? null)
  if (!ownHome && !defaultProbeHome) return runWithEnv(baseEnv)

  const sourceHome =
    ownHome ??
    deps.defaultSourceHome ??
    getEnv(baseEnv, deps.platform === 'win32' ? 'USERPROFILE' : 'HOME', deps.platform) ??
    null
  const sourceTokenPath = sourceHome ? antigravityTokenFile(sourceHome, deps.platform) : null
  let originalToken: string | null = null
  if (ownHome && sourceTokenPath) {
    try {
      originalToken = await readFile(sourceTokenPath, 'utf8')
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        throw new AgentRequestError(
          'auth_required',
          t('agent.antigravitySignedOut', { agent: deps.name }),
          null,
          { antigravityAuth: 'confirmed' },
        )
      }
      throw new Error(
        t('agent.antigravityLimitsFailed', {
          agent: deps.name,
          error: error instanceof Error ? error.message : String(error),
        }),
        { cause: error },
      )
    }
  } else if (sourceTokenPath) {
    // 默认账号在 Windows/macOS 多走系统钥匙串（本地 Token 文件不存在属正常）；若存在本地 Token 文件则一并同步。
    originalToken = await readFile(sourceTokenPath, 'utf8').catch(() => null)
  }

  const probeHome = ownHome
    ? antigravityUsageProbeHome(ownHome, deps.platform)
    : defaultProbeHome!
  const probeCliDir = path.join(probeHome, '.gemini', 'antigravity-cli')
  const probeTokenPath = antigravityTokenFile(probeHome, deps.platform)
  const sourceAuthState = sourceHome ? antigravityAuthStateFile(sourceHome) : null
  const probeAuthState = antigravityAuthStateFile(probeHome)

  await mkdir(path.dirname(probeTokenPath), { recursive: true, mode: 0o700 })
  await mkdir(probeCliDir, { recursive: true, mode: 0o700 })
  // 清理任何意外残留的 conversations 目录，彻底杜绝上游启动恢复逻辑干扰在线会话。
  await rm(path.join(probeCliDir, 'conversations'), { recursive: true, force: true }).catch(() => {})
  if (originalToken !== null) {
    await writeFile(probeTokenPath, originalToken, { encoding: 'utf8', mode: 0o600 })
  } else {
    await rm(probeTokenPath, { force: true }).catch(() => {})
  }

  const authStateText = sourceAuthState ? await readFile(sourceAuthState, 'utf8').catch(() => null) : null
  if (authStateText !== null) {
    await mkdir(path.dirname(probeAuthState), { recursive: true, mode: 0o700 })
    await writeFile(probeAuthState, authStateText, { encoding: 'utf8', mode: 0o600 })
  } else {
    await rm(probeAuthState, { force: true }).catch(() => {})
  }

  const probeEnv = withHome(baseEnv, probeHome, deps.platform)
  try {
    return await runWithEnv(probeEnv)
  } finally {
    const updatedToken = await readFile(probeTokenPath, 'utf8').catch(() => null)
    await rm(probeTokenPath, { force: true }).catch(() => {})
    if (
      originalToken !== null &&
      sourceHome &&
      sourceTokenPath &&
      updatedToken !== null &&
      updatedToken !== originalToken
    ) {
      const currentSource = await readFile(sourceTokenPath, 'utf8').catch(() => null)
      if (currentSource === originalToken) {
        await writeAgyTokenFile(sourceHome, updatedToken, deps.platform).catch(() => {})
      }
    }
    await pruneProbeLogs(probeCliDir, deps.platform).catch(() => {})
  }
}

interface UsageReplyResult {
  payload: unknown
  effectiveHome: string | null
  startedAt: number
  outputText: string
}

/**
 * Runs `agy usage --json` (falling back to `agy -p "/usage" --output-format json` on older CLI
 * versions without the `usage` subcommand) and returns the parsed JSON payload.
 */
async function askUsage(deps: AntigravityUsageDeps): Promise<UsageReplyResult> {
  const program = await resolveProgram(deps)
  const baseEnv = pollEnv(deps.env, deps.platform)
  return withIsolatedProbeHome(deps, baseEnv, async (env) => {
    if (shouldPreferUsageSubcommand(deps.version)) {
      const attempt = await runUsageInvocation(deps, program, env, USAGE_SUBCOMMAND_ARGS, true)
      if (attempt.ok) return attempt
    }
    const fallback = await runUsageInvocation(deps, program, env, PRINT_USAGE_ARGS, false)
    if (!fallback.ok) {
      throw new Error(t('agent.antigravity.noJson', { command: 'usage', code: 'null' }))
    }
    return fallback
  })
}

/**
 * Reads the account's quota groups via `agy usage --json` (or `agy -p "/usage" --output-format
 * json` on older `agy` versions). Only intended for Google or Gemini Enterprise sign-ins.
 */
export async function readAntigravityUsage(
  deps: AntigravityUsageDeps,
  now: number,
): Promise<VendorUsage> {
  const { payload: reply, effectiveHome, startedAt, outputText } = await askUsage(deps)
  const failed = replyError(reply)
  if (failed !== null) {
    if (isAgyTokenRefreshFailure(failed)) {
      throw new AgentRequestError(
        'auth_required',
        t('agent.antigravityTokenRefreshFailed', {
          agent: deps.name,
          detail: failed.slice(0, 180),
        }),
        null,
        { antigravityAuth: 'confirmed' },
      )
    }
    const action = await resolveAgyLimitsErrorAction(
      failed,
      outputText,
      effectiveHome,
      deps.platform,
      startedAt,
    )
    if (action) {
      throw new AntigravityLimitsError(
        t('agent.antigravityLimitsFailed', { agent: deps.name, error: failed }),
        action,
      )
    }
    if (isAgyExplicitAuthRejection(failed)) {
      throw new AgentRequestError(
        'auth_required',
        t('agent.antigravitySignedOut', { agent: deps.name }),
        null,
        { antigravityAuth: 'confirmed' },
      )
    }
    throw new Error(t('agent.antigravityLimitsFailed', { agent: deps.name, error: failed }))
  }
  const usage = parseAntigravityUsage(reply, now)
  if (!usage) {
    throw new Error(t('agent.unreadableLimits', { agent: deps.name, command: '/usage' }))
  }
  return usage
}

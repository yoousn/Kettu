// Non-intrusive Git working-tree snapshots for message rewind (keep vs revert modified files).
// Uses a temporary GIT_INDEX_FILE so real .git/index, HEAD, branches, and ignored files are never touched.

import { randomBytes } from 'node:crypto'
import { access, rm, rmdir, unlink } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import type { Exec } from './git/exec'
import { pathKey } from './paths'

const TREE_HASH_RE = /^[0-9a-f]{40}$/i
const CHECKOUT_CHUNK = 40

export interface GitTurnSnapshot {
  repoRoot: string
  treeHash: string
}

export interface RestoreGitSnapshotResult {
  status: 'restored' | 'unchanged' | 'missing' | 'error'
  changedFiles: number
  backup?: GitTurnSnapshot
  error?: string
}

function tempIndexPath(): string {
  return path.join(os.tmpdir(), `kettu-rewind-${process.pid}-${randomBytes(8).toString('hex')}.idx`)
}

function insideRepo(repoRoot: string, relPath: string, platform: Platform): string | null {
  if (!relPath || relPath.startsWith('/') || relPath.startsWith('\\')) return null
  const api = platform === 'win32' ? path.win32 : path.posix
  const resolved = api.resolve(repoRoot, relPath)
  const rootKey = pathKey(repoRoot, platform)
  const targetKey = pathKey(resolved, platform)
  const sep = api.sep
  const prefix = rootKey.endsWith(sep) ? rootKey : rootKey + sep
  if (!targetKey.startsWith(prefix)) return null
  // Never touch anything under .git
  const rel = resolved.slice(repoRoot.length).replace(/^[/\\]+/, '')
  const first = rel.split(/[/\\]/)[0]?.toLowerCase()
  if (first === '.git') return null
  return resolved
}

async function pruneEmptyParents(
  filePath: string,
  repoRoot: string,
  platform: Platform,
): Promise<void> {
  const api = platform === 'win32' ? path.win32 : path.posix
  const rootKey = pathKey(repoRoot, platform)
  let dir = api.dirname(filePath)
  while (pathKey(dir, platform) !== rootKey && dir !== api.dirname(dir)) {
    try {
      await rmdir(dir)
      dir = api.dirname(dir)
    } catch {
      break
    }
  }
}

async function hasGitAncestor(startDir: string): Promise<boolean> {
  let dir = path.resolve(startDir)
  while (true) {
    try {
      await access(path.join(dir, '.git'))
      return true
    } catch {
      const parent = path.dirname(dir)
      if (parent === dir) return false
      dir = parent
    }
  }
}

/**
 * Captures the current Git working tree (tracked + untracked non-ignored files) into a loose
 * Git tree object using a temporary index file. Returns null outside a Git repo or on error.
 */
export async function captureGitSnapshot(
  workDir: string,
  exec: Exec,
): Promise<GitTurnSnapshot | null> {
  if (!(await hasGitAncestor(workDir))) return null
  const top = await exec('git', ['rev-parse', '--show-toplevel'], {
    cwd: workDir,
    timeoutMs: 4_000,
  })
  if (top.code !== 0) return null
  const repoRoot = top.stdout.trim()
  if (!repoRoot) return null

  const tmpIdx = tempIndexPath()
  const env = { GIT_INDEX_FILE: tmpIdx }
  try {
    // Seed with HEAD when one exists so tracked-but-gitignored files remain represented.
    await exec('git', ['read-tree', 'HEAD'], { cwd: repoRoot, env, timeoutMs: 5_000 })
    const added = await exec('git', ['-c', 'core.autocrlf=false', 'add', '-A'], {
      cwd: repoRoot,
      env,
      timeoutMs: 10_000,
    })
    if (added.code !== 0) return null
    const tree = await exec('git', ['write-tree'], { cwd: repoRoot, env, timeoutMs: 5_000 })
    if (tree.code !== 0) return null
    const treeHash = tree.stdout.trim()
    if (!TREE_HASH_RE.test(treeHash)) return null
    return { repoRoot, treeHash }
  } finally {
    await rm(tmpIdx, { force: true }).catch(() => {})
  }
}

/**
 * Restores only the files that differ between `target.treeHash` and the current working tree,
 * returning a backup snapshot of the workspace before restoration so Put back can undo it.
 */
export async function restoreGitSnapshot(
  workDir: string,
  target: GitTurnSnapshot,
  exec: Exec,
  platform: Platform,
): Promise<RestoreGitSnapshotResult> {
  if (!TREE_HASH_RE.test(target.treeHash)) {
    return { status: 'missing', changedFiles: 0 }
  }
  const top = await exec('git', ['rev-parse', '--show-toplevel'], {
    cwd: workDir,
    timeoutMs: 4_000,
  })
  if (top.code !== 0) return { status: 'missing', changedFiles: 0 }
  const repoRoot = top.stdout.trim()
  if (!repoRoot || pathKey(repoRoot, platform) !== pathKey(target.repoRoot, platform)) {
    return { status: 'missing', changedFiles: 0 }
  }

  const kind = await exec('git', ['cat-file', '-t', target.treeHash], {
    cwd: repoRoot,
    timeoutMs: 4_000,
  })
  if (kind.code !== 0 || kind.stdout.trim() !== 'tree') {
    return { status: 'missing', changedFiles: 0 }
  }

  const backup = await captureGitSnapshot(repoRoot, exec)
  if (!backup) {
    return { status: 'error', changedFiles: 0, error: 'Could not snapshot current workspace' }
  }
  if (backup.treeHash === target.treeHash) {
    return { status: 'unchanged', changedFiles: 0, backup }
  }

  const diff = await exec(
    'git',
    [
      '-c',
      'core.quotepath=false',
      'diff-tree',
      '-r',
      '--no-renames',
      '--name-status',
      '-z',
      target.treeHash,
      backup.treeHash,
    ],
    { cwd: repoRoot, timeoutMs: 10_000 },
  )
  if (diff.code !== 0) {
    return {
      status: 'error',
      changedFiles: 0,
      backup,
      error: diff.stderr.trim() || diff.message || 'git diff-tree failed',
    }
  }

  const tokens = diff.stdout.split('\0')
  const toDelete: string[] = []
  const toUnlinkFirst: string[] = []
  const toCheckout: string[] = []
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const status = tokens[i]
    const relPath = tokens[i + 1]
    if (!status || !relPath) continue
    if (status === 'A') {
      toDelete.push(relPath)
    } else if (status === 'T') {
      toUnlinkFirst.push(relPath)
      toCheckout.push(relPath)
    } else {
      toCheckout.push(relPath)
    }
  }

  const deleteAndPrune = async (rel: string, prune: boolean): Promise<void> => {
    const full = insideRepo(repoRoot, rel, platform)
    if (!full) return
    await unlink(full).catch(async () => {
      await rm(full, { recursive: true, force: true }).catch(() => {})
    })
    if (prune) await pruneEmptyParents(full, repoRoot, platform)
  }

  for (const rel of toDelete) await deleteAndPrune(rel, true)
  for (const rel of toUnlinkFirst) await deleteAndPrune(rel, false)

  if (toCheckout.length > 0) {
    const tmpIdx = tempIndexPath()
    const env = { GIT_INDEX_FILE: tmpIdx }
    try {
      const readTree = await exec('git', ['read-tree', target.treeHash], {
        cwd: repoRoot,
        env,
        timeoutMs: 6_000,
      })
      if (readTree.code !== 0) {
        return {
          status: 'error',
          changedFiles: toDelete.length,
          backup,
          error: readTree.stderr.trim() || readTree.message || 'git read-tree failed',
        }
      }
      for (let i = 0; i < toCheckout.length; i += CHECKOUT_CHUNK) {
        const chunk = toCheckout.slice(i, i + CHECKOUT_CHUNK)
        const checkout = await exec(
          'git',
          ['-c', 'core.autocrlf=false', 'checkout-index', '-f', '--', ...chunk],
          {
            cwd: repoRoot,
            env,
            timeoutMs: 10_000,
          },
        )
        if (checkout.code !== 0) {
          return {
            status: 'error',
            changedFiles: toDelete.length + i,
            backup,
            error: checkout.stderr.trim() || checkout.message || 'git checkout-index failed',
          }
        }
      }
    } finally {
      await rm(tmpIdx, { force: true }).catch(() => {})
    }
  }

  return {
    status: 'restored',
    changedFiles: toDelete.length + toCheckout.length,
    backup,
  }
}

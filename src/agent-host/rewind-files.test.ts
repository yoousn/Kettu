import { mkdtemp, readFile, rm, stat, writeFile, mkdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Platform } from '@shared/platform'
import { createExec } from './git/exec'
import { captureGitSnapshot, restoreGitSnapshot } from './rewind-files'

const platform = process.platform as Platform
const dirs: string[] = []

async function makeTempRepo(): Promise<{ dir: string; exec: ReturnType<typeof createExec> }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-rewind-files-test-'))
  dirs.push(dir)
  const runner = createExec(() => process.env, { platform })
  await runner.exec('git', ['init'], { cwd: dir, timeoutMs: 5_000 })
  await runner.exec('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, timeoutMs: 5_000 })
  await runner.exec('git', ['config', 'user.name', 'Test'], { cwd: dir, timeoutMs: 5_000 })
  return { dir, exec: runner }
}

afterEach(async () => {
  while (dirs.length > 0) {
    const dir = dirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

describe('rewind-files git snapshots', () => {
  it('captures and restores tracked edits, deletions, new files, and Chinese paths without touching ignored files or HEAD', async () => {
    const { dir, exec } = await makeTempRepo()
    try {
      await writeFile(path.join(dir, '.gitignore'), 'ignored.log\n')
      await writeFile(path.join(dir, 'a.txt'), 'v1\n')
      await writeFile(path.join(dir, 'keep-deleted.txt'), 'original\n')
      await writeFile(path.join(dir, '中文.txt'), '初始内容\n')
      await writeFile(path.join(dir, 'ignored.log'), 'keep-me-ignored\n')
      await exec.exec('git', ['add', '.gitignore', 'a.txt', 'keep-deleted.txt', '中文.txt'], {
        cwd: dir,
        timeoutMs: 5_000,
      })
      await exec.exec('git', ['commit', '-m', 'init'], { cwd: dir, timeoutMs: 5_000 })

      // Make an uncommitted pre-turn edit and stage a different file to ensure index stays untouched.
      await writeFile(path.join(dir, 'a.txt'), 'pre-turn\n')
      await writeFile(path.join(dir, 'staged.txt'), 'staged-val\n')
      await exec.exec('git', ['add', 'staged.txt'], { cwd: dir, timeoutMs: 5_000 })

      const beforeHead = (await exec.exec('git', ['rev-parse', 'HEAD'], { cwd: dir, timeoutMs: 5_000 })).stdout.trim()
      const snap = await captureGitSnapshot(dir, exec.exec)
      expect(snap).not.toBeNull()

      // Simulate agent turn edits: modify, delete, create nested untracked file, update ignored file.
      await writeFile(path.join(dir, 'a.txt'), 'after-turn\n')
      await writeFile(path.join(dir, '中文.txt'), '修改后\n')
      await rm(path.join(dir, 'keep-deleted.txt'))
      await mkdir(path.join(dir, 'nested'), { recursive: true })
      await writeFile(path.join(dir, 'nested', 'new-file.txt'), 'created-by-agent\n')
      await writeFile(path.join(dir, 'ignored.log'), 'updated-ignored\n')

      // Revert to pre-turn snapshot.
      const res = await restoreGitSnapshot(dir, snap!, exec.exec, platform)
      expect(res.status).toBe('restored')
      expect(res.changedFiles).toBe(4)
      expect(res.backup).toBeDefined()

      expect(await readFile(path.join(dir, 'a.txt'), 'utf8')).toBe('pre-turn\n')
      expect(await readFile(path.join(dir, '中文.txt'), 'utf8')).toBe('初始内容\n')
      expect(await readFile(path.join(dir, 'keep-deleted.txt'), 'utf8')).toBe('original\n')
      await expect(stat(path.join(dir, 'nested', 'new-file.txt'))).rejects.toThrow()
      // Ignored file is untouched.
      expect(await readFile(path.join(dir, 'ignored.log'), 'utf8')).toBe('updated-ignored\n')
      // HEAD and real staged index remain intact.
      const afterHead = (await exec.exec('git', ['rev-parse', 'HEAD'], { cwd: dir, timeoutMs: 5_000 })).stdout.trim()
      expect(afterHead).toBe(beforeHead)
      const cached = (await exec.exec('git', ['diff', '--cached', '--name-only'], { cwd: dir, timeoutMs: 5_000 })).stdout.trim()
      expect(cached).toBe('staged.txt')

      // Put back using backup snapshot brings agent changes back!
      const putBack = await restoreGitSnapshot(dir, res.backup!, exec.exec, platform)
      expect(putBack.status).toBe('restored')
      expect(await readFile(path.join(dir, 'a.txt'), 'utf8')).toBe('after-turn\n')
      expect(await readFile(path.join(dir, '中文.txt'), 'utf8')).toBe('修改后\n')
      expect(await readFile(path.join(dir, 'nested', 'new-file.txt'), 'utf8')).toBe('created-by-agent\n')
    } finally {
      exec.killAll()
    }
  })

  it('returns null outside a git repo', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-non-git-test-'))
    dirs.push(dir)
    const runner = createExec(() => process.env, { platform })
    try {
      expect(await captureGitSnapshot(dir, runner.exec)).toBeNull()
    } finally {
      runner.killAll()
    }
  })
})

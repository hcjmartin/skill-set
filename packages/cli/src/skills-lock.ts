import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Result } from './errors.ts'
import { isNewerSkillsLockVersion, newerSkillsLockError, parseSkillsLock, type SkillsLock } from './lock.ts'

export const SKILLS_LOCK_FILE = 'skills-lock.json'

/** The project lock's entries; empty when the project has no skills-lock.json. */
export function readProjectSkillsLock(cwd: string): Result<SkillsLock['skills']> {
  const path = join(cwd, SKILLS_LOCK_FILE)
  if (!existsSync(path)) return { ok: true, data: {} }
  const parsed = parseSkillsLock(readFileSync(path, 'utf8'), { filename: SKILLS_LOCK_FILE })
  return parsed.ok ? { ok: true, data: parsed.data.skills } : parsed
}

/**
 * Stops on a project lock newer than this release supports. Every command that uses the lock calls
 * this before it spawns or writes anything. Only the version is judged: a missing or malformed lock
 * passes, and is reported where the lock is read.
 */
export function refuseNewerSkillsLock(cwd: string): Result<void> {
  let version: unknown
  try {
    version = (JSON.parse(readFileSync(join(cwd, SKILLS_LOCK_FILE), 'utf8')) as { version?: unknown } | null)?.version
  } catch {
    return { ok: true, data: undefined }
  }
  if (!isNewerSkillsLockVersion(version)) return { ok: true, data: undefined }
  return { ok: false, error: newerSkillsLockError(version, SKILLS_LOCK_FILE) }
}

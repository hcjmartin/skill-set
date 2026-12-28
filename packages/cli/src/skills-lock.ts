import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Result } from './errors.ts'
import { isNewerSkillsLockVersion, newerSkillsLockError, parseSkillsLock, SKILLS_LOCK_VERSIONS, type SkillsLock } from './lock.ts'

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
export function refuseNewerSkillsLock(cwd: string, outcome?: string): Result<void> {
  let version: unknown
  try {
    version = (JSON.parse(readFileSync(join(cwd, SKILLS_LOCK_FILE), 'utf8')) as { version?: unknown } | null)?.version
  } catch {
    return { ok: true, data: undefined }
  }
  if (!isNewerSkillsLockVersion(version)) return { ok: true, data: undefined }
  return { ok: false, error: newerSkillsLockError(version, SKILLS_LOCK_FILE, outcome) }
}

/**
 * Best-effort cleanup. Only edit the same supported lock we inspected.
 * `warn` receives a message when a lock file exists but could not be updated.
 */
export function dropSkillsLockEntries(
  cwd: string,
  skills: readonly string[],
  warn?: (message: string) => void,
): Result<void> {
  const path = join(cwd, SKILLS_LOCK_FILE)
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as { version?: number; skills?: Record<string, unknown> }
    if (isNewerSkillsLockVersion(raw.version)) {
      return { ok: false, error: newerSkillsLockError(raw.version, SKILLS_LOCK_FILE, 'Cleanup stopped. Earlier changes may remain.') }
    }
    if (raw.version === undefined || !SKILLS_LOCK_VERSIONS.includes(raw.version)) return { ok: true, data: undefined }
    const entries = raw.skills
    if (entries && typeof entries === 'object' && !Array.isArray(entries) && skills.some((key) => Object.hasOwn(entries, key))) {
      for (const key of skills) delete entries[key]
      writeFileSync(path, `${JSON.stringify(raw, null, 2)}\n`)
    }
  } catch {
    // Missing, malformed or inaccessible locks cannot be cleaned up.
    if (existsSync(path)) warn?.(`Could not update ${SKILLS_LOCK_FILE}; it may still list removed skills.`)
  }
  return { ok: true, data: undefined }
}

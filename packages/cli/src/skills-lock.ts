import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Result } from './errors.ts'
import { isKnownSkillsLockVersion, parseSkillsLock, type SkillsLock } from './lock.ts'

export const SKILLS_LOCK_FILE = 'skills-lock.json'

export interface ProjectSkillsLock {
  /** undefined when the project has no skills-lock.json. */
  version: number | undefined
  /** False for a version newer than this release reads: never write to it. */
  writable: boolean
  skills: SkillsLock['skills']
}

let noticeSink: ((line: string) => void) | undefined
let noticed = false

/** Routes the once-per-run newer-lock warning; returns a function that detaches it. */
export function setSkillsLockNoticeSink(sink: (line: string) => void): () => void {
  noticeSink = sink
  noticed = false
  return () => {
    noticeSink = undefined
    noticed = false
  }
}

function noticeNewerVersion(version: number): void {
  if (noticed) return
  noticed = true
  noticeSink?.(
    `warning: skills-lock.json is version ${version}, newer than this skill-set reads. skill-set will not change that file; update skill-set to keep it in step.`,
  )
}

export function readProjectSkillsLock(cwd: string): Result<ProjectSkillsLock> {
  const path = join(cwd, SKILLS_LOCK_FILE)
  if (!existsSync(path)) return { ok: true, data: { version: undefined, writable: true, skills: {} } }
  const parsed = parseSkillsLock(readFileSync(path, 'utf8'), { filename: SKILLS_LOCK_FILE })
  if (!parsed.ok) return parsed
  const writable = isKnownSkillsLockVersion(parsed.data.version)
  if (!writable) noticeNewerVersion(parsed.data.version)
  return { ok: true, data: { version: parsed.data.version, writable, skills: parsed.data.skills } }
}

/** True unless the project lock declares a version this release must not write. */
export function isWritableSkillsLock(raw: unknown): boolean {
  const version = (raw as { version?: unknown } | null)?.version
  return typeof version === 'number' && isKnownSkillsLockVersion(version)
}

export interface SkillsLockGuard {
  /** The lock's version when it is newer than this release reads; upstream must not write it. */
  readonly newer: number | undefined
  /** Restores the original bytes only for an unknown lock version. */
  restore(): void
}

/** Brackets one upstream spawn, preserving an unknown lock version byte-for-byte. */
export function guardSkillsLock(cwd: string): SkillsLockGuard {
  const path = join(cwd, SKILLS_LOCK_FILE)
  if (!existsSync(path)) return { newer: undefined, restore() {} }
  const bytes = readFileSync(path)
  let before: { version?: unknown; skills?: unknown }
  try {
    before = JSON.parse(bytes.toString('utf8')) as typeof before
  } catch {
    return { newer: undefined, restore() {} }
  }
  const version = before?.version
  if (typeof version !== 'number') return { newer: undefined, restore() {} }

  if (!isKnownSkillsLockVersion(version)) {
    return {
      newer: version,
      restore() {
        if (!existsSync(path) || !readFileSync(path).equals(bytes)) writeFileSync(path, bytes)
      },
    }
  }
  return { newer: undefined, restore() {} }
}

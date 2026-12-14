import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Result } from './errors.ts'
import { compatFolderHash } from './hash.ts'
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
  /** Puts the lock back in the version it had before the spawn. */
  restore(): void
}

type RawEntry = Record<string, unknown>

/**
 * Brackets one upstream spawn. skills 1.8+ rewrites a version 1 lock as version 2 on any write, and
 * clears the hash of entries it cannot re-verify. A version 1 lock is put back as version 1: entries
 * the spawn left alone keep their original bytes, and new or changed ones are recorded in v1 form.
 * A newer lock's bytes are restored if anything changed them.
 */
export function guardSkillsLock(cwd: string, folderOf: (key: string) => string): SkillsLockGuard {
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
  if (version !== 1 || !isEntryRecord(before.skills)) return { newer: undefined, restore() {} }

  const original = before as { version: 1; skills: Record<string, RawEntry> }
  return {
    newer: undefined,
    restore() {
      if (!existsSync(path)) return
      let after: { version?: unknown; skills?: unknown }
      try {
        after = JSON.parse(readFileSync(path, 'utf8')) as typeof after
      } catch {
        return
      }
      if (after?.version === 1 || !isEntryRecord(after?.skills)) return
      writeFileSync(path, serializeV1Lock(original, after.skills, folderOf))
    },
  }
}

function isEntryRecord(value: unknown): value is Record<string, RawEntry> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const IDENTITY_FIELDS = ['source', 'sourceType', 'ref', 'skillPath'] as const

/** The v1 lock after a spawn: upstream decided which skills exist, the original keeps every untouched entry. */
export function serializeV1Lock(
  original: { skills: Record<string, RawEntry> },
  current: Record<string, RawEntry>,
  folderOf: (key: string) => string,
): string {
  const skills: Record<string, RawEntry> = {}
  for (const key of Object.keys(current).sort()) {
    const next = current[key]!
    const prev = Object.hasOwn(original.skills, key) ? original.skills[key] : undefined
    const folder = folderOf(key)
    const legacy = existsSync(join(folder, 'SKILL.md')) ? compatFolderHash(folder) : undefined
    const sameIdentity = prev !== undefined && IDENTITY_FIELDS.every((f) => prev[f] === next[f])
    // Unchanged content, or upstream itself could not re-verify it (an empty v2 hash): keep the original.
    if (prev !== undefined && sameIdentity && (legacy === prev.computedHash || !next.computedHash)) {
      skills[key] = prev
      continue
    }
    const v1: RawEntry = { ...next, computedHash: legacy ?? (typeof prev?.computedHash === 'string' ? prev.computedHash : '') }
    // v2-only fields: a v1 entry carries no commit, and its hash always covers the whole folder.
    delete v1.commit
    delete v1.computedHashScope
    skills[key] = v1
  }
  return `${JSON.stringify({ ...original, version: 1, skills }, null, 2)}\n`
}

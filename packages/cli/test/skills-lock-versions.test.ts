import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { ErrorCodes } from '../src/errors.ts'
import { compatFolderHash, specFolderHash } from '../src/hash.ts'
import { SETS_DIR } from '../src/project.ts'
import { SKILLS_DIR, type CommandRunner } from '../src/resolver.ts'
import { run } from '../src/run.ts'
import { installedSkillName } from '../src/skill-name.ts'
import type { Writer } from '../src/ui.ts'

// SKI-237: project locks in every version skill-set meets. The fake below models the lock
// behaviour of the pinned skills@1.11.0 (read v1 and v2, always write v2, refuse anything newer
// unless --no-lockfile) and of skills@1.7.0, which older skill-set releases ran (v1 only).

type Entry = Record<string, unknown>
interface Lock {
  version: number
  skills: Record<string, Entry>
}

const dirs: string[] = []
afterAll(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function project(): string {
  const cwd = mkdtempSync(join(tmpdir(), 'skill-set-lockv-'))
  dirs.push(cwd)
  return cwd
}

const lockPath = (cwd: string): string => join(cwd, 'skills-lock.json')
const readLock = (cwd: string): Lock => JSON.parse(readFileSync(lockPath(cwd), 'utf8')) as Lock
const folderOf = (cwd: string, skill: string): string => join(cwd, SKILLS_DIR, installedSkillName(skill))

/** Stands in for upstream's v2 content hash: any digest the v1 hash cannot reproduce. */
function v2Hash(folder: string): string {
  return createHash('sha256').update(`v2:${specFolderHash(folder)}`).digest('hex')
}

function writeSkill(cwd: string, skill: string, body = `Body of ${skill}.`): void {
  const folder = folderOf(cwd, skill)
  rmSync(folder, { recursive: true, force: true })
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, 'SKILL.md'), `---\nname: ${skill}\ndescription: "Does ${skill} things."\n---\n\n${body}\n`)
}

interface Upstream {
  runner: CommandRunner
  calls: string[][]
}

function upstream(version: '1.11.0' | '1.7.0'): Upstream {
  const calls: string[][] = []
  const fail = (stderr: string) => ({ ok: true as const, data: { exitCode: 1, stdout: '', stderr } })

  const runner: CommandRunner = async (command, args, opts) => {
    calls.push([command, ...args])
    const cwd = opts!.cwd!
    const noLockfile = args.includes('--no-lockfile')
    const verb = args[2]

    // Upstream readLocalLock.
    const read = (): Lock | string => {
      if (!existsSync(lockPath(cwd))) return { version: version === '1.7.0' ? 1 : 2, skills: {} }
      const lock = readLock(cwd)
      if (version === '1.7.0') return lock
      if (lock.version !== 1 && lock.version !== 2) return `unsupported lock version ${lock.version} (expected 2)`
      if (lock.version === 1) {
        for (const [name, entry] of Object.entries(lock.skills)) {
          const folder = folderOf(cwd, name)
          const verified = existsSync(join(folder, 'SKILL.md')) && compatFolderHash(folder) === entry.computedHash
          entry.computedHash = verified ? v2Hash(folder) : ''
        }
        lock.version = 2
      }
      return lock
    }
    const write = (lock: Lock): void => {
      const skills = Object.fromEntries(Object.keys(lock.skills).sort().map((k) => [k, lock.skills[k]]))
      writeFileSync(lockPath(cwd), `${JSON.stringify({ version: lock.version, skills }, null, 2)}\n`)
    }
    const hashOf = (folder: string): string => (version === '1.7.0' ? compatFolderHash(folder) : v2Hash(folder))

    if (verb === 'add') {
      if (args.includes('--list')) return { ok: true, data: { exitCode: 0, stdout: '◇ Found 1 skill\n', stderr: '' } }
      const lock = noLockfile ? undefined : read()
      if (typeof lock === 'string') return fail(lock)
      const sourceArg = args[3]!
      const at = sourceArg.lastIndexOf('#')
      const source = at > 0 ? sourceArg.slice(0, at) : sourceArg
      const ref = at > 0 ? sourceArg.slice(at + 1) : undefined
      const flag = args.indexOf('--skill')
      const skill = flag === -1 ? source.split('/').pop()! : args[flag + 1]!
      writeSkill(cwd, skill)
      if (lock !== undefined) {
        lock.skills[skill] = {
          source,
          ...(ref === undefined ? {} : { ref }),
          ...(version === '1.7.0' ? {} : { commit: 'c'.repeat(40) }),
          skillPath: `skills/${skill}/SKILL.md`,
          sourceType: 'github',
          computedHash: hashOf(folderOf(cwd, skill)),
        }
        write(lock)
      }
      const result = [{ name: skill, status: 'installed', source, ref: ref ?? null, security: null }]
      return { ok: true, data: { exitCode: 0, stdout: JSON.stringify(result), stderr: '' } }
    }
    if (verb === 'update' || verb === 'remove') {
      const lock = read()
      if (typeof lock === 'string') return fail(lock)
      for (const skill of args.slice(3).filter((a) => !a.startsWith('-'))) {
        if (verb === 'update') {
          appendFileSync(join(folderOf(cwd, skill), 'SKILL.md'), '\nUpdated content.\n')
          lock.skills[skill] = { ...lock.skills[skill], computedHash: hashOf(folderOf(cwd, skill)) }
        } else {
          rmSync(folderOf(cwd, skill), { recursive: true, force: true })
          delete lock.skills[skill]
        }
      }
      write(lock)
      return { ok: true, data: { exitCode: 0, stdout: '', stderr: '' } }
    }
    return fail(`unexpected ${verb}`)
  }
  return { runner, calls }
}

async function cli(cwd: string, up: Upstream, argv: string[]): Promise<{ code: number; out: string; err: string }> {
  let out = ''
  let err = ''
  const stdout: Writer = { write: (s: string) => (out += s) }
  const stderr: Writer = { write: (s: string) => (err += s) }
  const code = await run(argv, { cwd, runner: up.runner, interactive: false, ci: false, stdout, stderr })
  return { code, out, err }
}

const verbs = (up: Upstream): string[] => up.calls.map((c) => c[3]!)

describe('a version 2 skills-lock.json written by the latest upstream', () => {
  it('installs a set into it and keeps it at version 2 with existing entries untouched', async () => {
    const cwd = project()
    writeSkill(cwd, 'existing')
    const existing = {
      commit: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
      computedHash: v2Hash(folderOf(cwd, 'existing')),
      skillPath: 'skills/existing/SKILL.md',
      source: 'someone/else',
      sourceType: 'github',
    }
    writeFileSync(lockPath(cwd), `${JSON.stringify({ skills: { existing }, version: 2 }, null, 2)}\n`)
    const up = upstream('1.11.0')

    await cli(cwd, up, ['init', 'kit', 'hcjmartin/alpha-repo@alpha', 'hcjmartin/beta-repo'])
    const { code, out, err } = await cli(cwd, up, ['install', 'kit'])

    expect(code, err).toBe(0)
    expect(out).toContain('2 installed, 0 skipped, 0 failed')
    expect(err).not.toContain('newer than this skill-set reads')
    const lock = readLock(cwd)
    expect(lock.version).toBe(2)
    expect(lock.skills.existing).toEqual(existing)
    expect(Object.keys(lock.skills).sort()).toEqual(['alpha', 'beta-repo', 'existing'])
    expect(lock.skills.alpha).toMatchObject({ commit: 'c'.repeat(40), source: 'hcjmartin/alpha-repo' })
    expect(up.calls.every((c) => !c.includes('--no-lockfile'))).toBe(true)
  })
})

describe('a version 1 skills-lock.json', () => {
  const cwd = project()
  const up = upstream('1.11.0')
  // One entry the pinned 1.7.0 recorded for a GitHub blob install: its hash is a server snapshot
  // hash that no local bytes reproduce, so skills 1.8+ would clear it when migrating.
  writeSkill(cwd, 'keep-me')
  const keepMe = { source: 'someone/else', sourceType: 'github', computedHash: '9'.repeat(64), ref: 'main' }
  writeFileSync(lockPath(cwd), `${JSON.stringify({ version: 1, skills: { 'keep-me': keepMe } }, null, 2)}\n`)

  it('install keeps it at version 1, records the new skills in v1 form, and loses nothing', async () => {
    await cli(cwd, up, ['init', 'kit', 'hcjmartin/alpha-repo@alpha', 'hcjmartin/beta-repo@beta'])
    const { code, err } = await cli(cwd, up, ['install', 'kit'])
    expect(code, err).toBe(0)
    const lock = readLock(cwd)
    expect(lock.version).toBe(1)
    expect(lock.skills['keep-me']).toEqual(keepMe)
    for (const skill of ['alpha', 'beta']) {
      expect(lock.skills[skill]).not.toHaveProperty('commit')
      expect(lock.skills[skill]!.computedHash).toBe(compatFolderHash(folderOf(cwd, skill)))
    }
  })

  it('lock and verify read it', async () => {
    expect((await cli(cwd, up, ['lock', 'kit'])).code).toBe(0)
    const verified = await cli(cwd, up, ['verify', 'kit'])
    expect(verified.code, verified.err).toBe(0)
  })

  it('update keeps it at version 1 and records the updated content', async () => {
    const { code, err } = await cli(cwd, up, ['update', 'kit', '--yes'])
    expect(code, err).toBe(0)
    expect(verbs(up).at(-1)).toBe('update')
    const lock = readLock(cwd)
    expect(lock.version).toBe(1)
    expect(lock.skills['keep-me']).toEqual(keepMe)
    expect(readFileSync(join(folderOf(cwd, 'alpha'), 'SKILL.md'), 'utf8')).toContain('Updated content.')
    expect(lock.skills.alpha!.computedHash).toBe(compatFolderHash(folderOf(cwd, 'alpha')))
  })

  it('remove keeps it at version 1 and drops only the removed skills', async () => {
    const { code, err } = await cli(cwd, up, ['remove', 'kit', '--yes'])
    expect(code, err).toBe(0)
    expect(verbs(up).at(-1)).toBe('remove')
    const lock = readLock(cwd)
    expect(lock.version).toBe(1)
    expect(lock.skills).toEqual({ 'keep-me': keepMe })
    expect(existsSync(folderOf(cwd, 'alpha'))).toBe(false)
    expect(existsSync(folderOf(cwd, 'keep-me'))).toBe(true)
  })
})

describe('a skills-lock.json version newer than skill-set reads', () => {
  const v3 = (skills: Record<string, Entry>): string =>
    `${JSON.stringify({ version: 3, generatedBy: 'skills@9.0.0', skills }, null, 2)}\n`

  it('still installs, warns once, and leaves the file byte-for-byte unchanged', async () => {
    const cwd = project()
    const original = v3({ other: { source: 'a/b', sourceType: 'github', computedHash: 'x', integrity: { algo: 'sha512' } } })
    writeFileSync(lockPath(cwd), original)
    const up = upstream('1.11.0')
    await cli(cwd, up, ['init', 'kit', 'hcjmartin/alpha-repo@alpha', 'hcjmartin/beta-repo#v1.0.0'])

    const { code, out, err } = await cli(cwd, up, ['install', 'kit'])

    expect(code, err).toBe(0)
    expect(out).toContain('2 installed, 0 skipped, 0 failed')
    expect(err.split('newer than this skill-set reads').length - 1).toBe(1)
    expect(readFileSync(lockPath(cwd), 'utf8')).toBe(original)
    expect(existsSync(folderOf(cwd, 'alpha'))).toBe(true)
    expect(existsSync(folderOf(cwd, 'beta-repo'))).toBe(true)
    const adds = up.calls.filter((c) => c[3] === 'add' && !c.includes('--list'))
    expect(adds).toHaveLength(2)
    expect(adds.every((c) => c.includes('--no-lockfile'))).toBe(true)
  })

  it('refuses update and remove of skills before running anything, and changes nothing', async () => {
    const cwd = project()
    const up = upstream('1.11.0')
    await cli(cwd, up, ['init', 'kit', 'hcjmartin/alpha-repo@alpha'])
    await cli(cwd, up, ['install', 'kit'])
    const original = v3({ alpha: { source: 'hcjmartin/alpha-repo', sourceType: 'github', computedHash: 'x' } })
    writeFileSync(lockPath(cwd), original)
    const spawns = up.calls.length

    const updated = await cli(cwd, up, ['update', 'kit', '--yes', '--json'])
    expect(updated.code).not.toBe(0)
    expect(JSON.parse(updated.out)).toMatchObject({ ok: false, error: { code: ErrorCodes.LOCK_VERSION } })

    const removed = await cli(cwd, up, ['remove', 'kit', '--yes'])
    expect(removed.code).not.toBe(0)
    expect(removed.err).toContain('skills-lock.json is version 3')
    expect(removed.err).toContain('The set "kit" was not removed')
    expect(existsSync(join(cwd, SETS_DIR, 'kit'))).toBe(true)

    expect(up.calls.length).toBe(spawns)
    expect(readFileSync(lockPath(cwd), 'utf8')).toBe(original)
  })

  it('fails clearly, naming the skill, when an entry lacks a field skill-set needs', async () => {
    const cwd = project()
    const original = v3({ 'broken-skill': { source: 'a/b', computedHash: 'x' } })
    writeFileSync(lockPath(cwd), original)
    const up = upstream('1.11.0')
    await cli(cwd, up, ['init', 'kit', 'hcjmartin/alpha-repo@alpha'])

    const { code, out } = await cli(cwd, up, ['install', 'kit', '--json'])

    expect(code).not.toBe(0)
    const envelope = JSON.parse(out) as { ok: boolean; error: { message: string; hint?: string } }
    expect(envelope.ok).toBe(false)
    expect(envelope.error.message).toContain('records skill "broken-skill" without a usable "sourceType"')
    expect(envelope.error.hint).toContain('Update skill-set')
    expect(up.calls.filter((c) => c[3] === 'add')).toHaveLength(0)
    expect(readFileSync(lockPath(cwd), 'utf8')).toBe(original)
  })
})

describe('mixed history', () => {
  it('a set installed by an older CLI, then a current `npx skills add`, then `skill-set install`', async () => {
    const cwd = project()
    // Older skill-set releases ran skills@1.7.0, which writes a version 1 lock.
    const older = upstream('1.7.0')
    await cli(cwd, older, ['init', 'kit', 'hcjmartin/alpha-repo@alpha', 'hcjmartin/beta-repo@beta'])
    expect((await cli(cwd, older, ['install', 'kit'])).code).toBe(0)
    expect((await cli(cwd, older, ['lock', 'kit'])).code).toBe(0)
    expect(readLock(cwd).version).toBe(1)

    // The user runs a current `npx skills add` directly; upstream migrates the lock to version 2.
    const current = upstream('1.11.0')
    await current.runner('npx', ['-y', 'skills@1.11.0', 'add', 'someone/gamma-repo', '--skill', 'gamma', '--yes'], { cwd })
    expect(readLock(cwd).version).toBe(2)

    const { code, err } = await cli(cwd, current, ['install', 'kit'])
    expect(code, err).toBe(0)
    const lock = readLock(cwd)
    expect(lock.version).toBe(2)
    expect(Object.keys(lock.skills).sort()).toEqual(['alpha', 'beta', 'gamma'])
    const verified = await cli(cwd, current, ['verify', 'kit'])
    expect(verified.code, verified.err).toBe(0)
  })
})

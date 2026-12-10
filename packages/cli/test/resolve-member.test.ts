import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { ErrorCodes } from '../src/errors.ts'
import { specFolderHash } from '../src/hash.ts'
import { locateMember, resolveMember, SKILLS_DIR, type CommandRunner } from '../src/resolver.ts'

// Hermetic table over resolveMember's discovery branches: the runner stands in for the
// upstream CLI, so every lock-diff path is reachable without a network or a real spawn.

interface LockEntry {
  source: string
  sourceType: string
  computedHash: string
  ref?: string
}

const HASH = 'a'.repeat(64)

function entry(source: string, ref?: string): LockEntry {
  return { source, sourceType: 'github', computedHash: HASH, ...(ref === undefined ? {} : { ref }) }
}

const dirs: string[] = []
afterAll(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function project(seed?: Record<string, LockEntry>): string {
  const cwd = mkdtempSync(join(tmpdir(), 'skill-set-resolve-'))
  dirs.push(cwd)
  if (seed !== undefined) {
    writeLock(cwd, seed)
    for (const skill of Object.keys(seed)) addFolder(cwd, skill)
  }
  return cwd
}

function writeLock(cwd: string, skills: Record<string, LockEntry>): void {
  writeFileSync(join(cwd, 'skills-lock.json'), `${JSON.stringify({ version: 1, skills }, null, 2)}\n`)
}

function addFolder(cwd: string, skill: string): void {
  const folder = join(cwd, SKILLS_DIR, skill)
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, 'SKILL.md'), `---\nname: ${skill}\n---\n\nBody.\n`)
}

/** A runner that simulates the install by writing the given after-state, then exits 0. */
function installs(
  cwd: string,
  after: Record<string, LockEntry>,
  opts?: { skipFolders?: boolean },
): CommandRunner {
  return async (_command, args) => {
    if (args.includes('--list')) {
      return {
        ok: true,
        data: { exitCode: 0, stdout: `\u001b[?25h◇ Found \u001b[32m${Object.keys(after).length}\u001b[0m skills\n`, stderr: '' },
      }
    }
    writeLock(cwd, after)
    if (opts?.skipFolders !== true) for (const skill of Object.keys(after)) addFolder(cwd, skill)
    const skillFlag = args.indexOf('--skill')
    const name = skillFlag === -1 ? Object.keys(after)[0]! : args[skillFlag + 1]!
    return {
      ok: true,
      data: { exitCode: 0, stdout: JSON.stringify([{ name, status: 'installed', security: null }]), stderr: '' },
    }
  }
}

/** A runner that touches nothing — upstream's in-place update of an already-present skill. */
function noopInstall(name = 'find-skills'): CommandRunner {
  return async (_command, args) => ({
    ok: true,
    data: {
      exitCode: 0,
      stdout: args.includes('--list') ? '◇ Found 1 skill\n' : JSON.stringify([{ name, status: 'installed', security: null }]),
      stderr: '',
    },
  })
}

describe('resolveMember discovery', () => {
  it('tier 1: a fresh unnamed install resolves via the new lock key', async () => {
    const cwd = project()
    const runner = installs(cwd, { 'find-skills': entry('vercel-labs/agent-skills') })
    const result = await resolveMember('vercel-labs/agent-skills', { cwd, runner })
    expect(result.ok, result.ok ? '' : result.error.message).toBe(true)
    if (!result.ok) return
    expect(result.data.skill).toBe('find-skills')
    expect(result.data.computedHash).toBe(specFolderHash(join(cwd, SKILLS_DIR, 'find-skills')))
    expect(result.data.sourceType).toBe('github')
  })

  it('a named locator resolves without any lock diff', async () => {
    const cwd = project({ 'find-skills': entry('vercel-labs/agent-skills') })
    const result = await resolveMember('vercel-labs/skills@find-skills', { cwd, runner: noopInstall() })
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.data.skill).toBe('find-skills')
  })

  it('an unnamed reinstall resolves from the structured result', async () => {
    const cwd = project({
      'find-skills': entry('vercel-labs/agent-skills'),
      unrelated: entry('someone/else'),
    })
    const result = await resolveMember('vercel-labs/agent-skills', { cwd, runner: noopInstall() })
    expect(result.ok, result.ok ? '' : result.error.message).toBe(true)
    if (result.ok) expect(result.data.skill).toBe('find-skills')
  })

  it('a pinned ref keeps the matching structured result and lock metadata', async () => {
    const cwd = project({
      stable: entry('owner/repo', 'v1'),
      next: entry('owner/repo', 'v2'),
    })
    const result = await resolveMember('owner/repo#v2', { cwd, runner: noopInstall('next') })
    expect(result.ok, result.ok ? '' : result.error.message).toBe(true)
    if (!result.ok) return
    expect(result.data.skill).toBe('next')
    expect(result.data.ref).toBe('v2')
  })

  it('uses the JSON result to disambiguate several same-source lock entries', async () => {
    const cwd = project({ alpha: entry('owner/repo'), beta: entry('owner/repo') })
    const result = await resolveMember('owner/repo', { cwd, runner: noopInstall('alpha') })
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.data.skill).toBe('alpha')
  })

  it('fails when the JSON result names a skill that is absent from the lock', async () => {
    const cwd = project({ unrelated: entry('someone/else') })
    const result = await resolveMember('owner/repo', { cwd, runner: noopInstall('missing') })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.code).toBe(ErrorCodes.RESOLVE_NO_LOCK_ENTRY)
  })

  it('a fresh install of several skills fails the one-skill rule before writing anything', async () => {
    const cwd = project()
    const runner = installs(cwd, { one: entry('owner/repo'), two: entry('owner/repo') })
    const result = await resolveMember('owner/repo', { cwd, runner })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.code).toBe(ErrorCodes.RESOLVE_AMBIGUOUS)
    expect(result.error.message).toContain('matches 2 available skills')
    expect(result.error.message).toContain('Nothing was installed')
    expect(result.error.hint).toBe('Name one skill explicitly, e.g. "owner/repo@<skill-name>". Run "npx skills add owner/repo --list" to see the available names.')
    expect(result.error.data).toMatchObject({ count: 2, candidates: [] })
    expect(existsSync(join(cwd, 'skills-lock.json'))).toBe(false)
    expect(existsSync(join(cwd, SKILLS_DIR, 'one'))).toBe(false)
    expect(existsSync(join(cwd, SKILLS_DIR, 'two'))).toBe(false)
  })

  it('fails closed when successful --list output has no dependable count', async () => {
    const cwd = project()
    let calls = 0
    const runner: CommandRunner = async () => {
      calls++
      return { ok: true, data: { exitCode: 0, stdout: 'Available Skills\n', stderr: '' } }
    }
    const result = await resolveMember('owner/repo', { cwd, runner })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.code).toBe(ErrorCodes.RESOLVE_FAILED)
    expect(result.error.message).toContain('did not report how many skills are available')
    expect(calls).toBe(1)
    expect(existsSync(join(cwd, 'skills-lock.json'))).toBe(false)
  })

  it('a named skill absent from the lock fails with RESOLVE_NO_LOCK_ENTRY', async () => {
    const cwd = project()
    const runner = installs(cwd, { other: entry('owner/repo') })
    const result = await resolveMember('owner/repo@missing', { cwd, runner })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe(ErrorCodes.RESOLVE_NO_LOCK_ENTRY)
  })

  it('a locked skill whose folder is missing fails with RESOLVE_FOLDER_MISSING', async () => {
    const cwd = project()
    const runner = installs(cwd, { ghost: entry('owner/repo') }, { skipFolders: true })
    const result = await resolveMember('owner/repo', { cwd, runner })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe(ErrorCodes.RESOLVE_FOLDER_MISSING)
  })

  it('a non-zero upstream exit fails with RESOLVE_FAILED and the exit code', async () => {
    const cwd = project()
    const runner: CommandRunner = async () => ({
      ok: true,
      data: { exitCode: 7, stdout: JSON.stringify([{ name: 'repo', status: 'failed', error: 'network error' }]), stderr: '' },
    })
    const result = await resolveMember('owner/repo', { cwd, runner })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.code).toBe(ErrorCodes.RESOLVE_FAILED)
    expect(result.error.data).toMatchObject({ exitCode: 7 })
  })

  it('an empty locator fails fast without spawning', async () => {
    const cwd = project()
    let spawned = false
    const runner: CommandRunner = async () => {
      spawned = true
      return { ok: true, data: { exitCode: 0, stdout: '', stderr: '' } }
    }
    const result = await resolveMember('  ', { cwd, runner })
    expect(result.ok).toBe(false)
    expect(spawned).toBe(false)
  })
})

// TEMPORARY (SKI-113; remove with SKI-139): well-known installs run without --json, so the
// installed skill and its hash come from skills-lock.json, not a structured result.
describe('resolveMember: bare-domain well-known members (SKI-113 workaround)', () => {
  function wellKnownEntry(source = 'proseify.xyz', computedHash = HASH): LockEntry {
    return { source, sourceType: 'well-known', computedHash }
  }

  /** Stands in for skills@1.7.0's well-known flow: human output only, lock entry keyed by install name. */
  function wellKnownInstall(cwd: string, install: Record<string, LockEntry>, calls: string[][]): CommandRunner {
    return async (_command, args) => {
      calls.push([...args])
      if (args.includes('--json')) {
        return { ok: true, data: { exitCode: 1, stdout: '{"error":"--json is not yet supported for well-known skill sources."}', stderr: '' } }
      }
      if (args.includes('--list')) {
        return { ok: true, data: { exitCode: 0, stdout: `◇ Found ${Object.keys(install).length} skill\n`, stderr: '' } }
      }
      const existing = existsSync(join(cwd, 'skills-lock.json'))
        ? (JSON.parse(readFileSync(join(cwd, 'skills-lock.json'), 'utf8')) as { skills: Record<string, LockEntry> }).skills
        : {}
      writeLock(cwd, { ...existing, ...install })
      for (const skill of Object.keys(install)) addFolder(cwd, skill)
      return { ok: true, data: { exitCode: 0, stdout: '◇ Installation complete\n', stderr: '' } }
    }
  }

  it('a named member spawns without --json and resolves from the lock entry', async () => {
    const cwd = project({ unrelated: entry('someone/else') })
    const calls: string[][] = []
    const runner = wellKnownInstall(cwd, { 'anti-prose-slop': wellKnownEntry() }, calls)
    const output: string[] = []
    const result = await resolveMember('https://proseify.xyz@anti-prose-slop', { cwd, runner, onUpstreamOutput: (o) => output.push(o) })
    expect(result.ok, result.ok ? '' : result.error.message).toBe(true)
    if (!result.ok) return
    expect(calls).toEqual([['-y', expect.stringMatching(/^skills@/), 'add', 'https://proseify.xyz', '--skill', 'anti-prose-slop', '--yes']])
    expect(result.data).toEqual({
      skill: 'anti-prose-slop',
      lockKey: 'anti-prose-slop',
      computedHash: specFolderHash(join(cwd, SKILLS_DIR, 'anti-prose-slop')),
      sourceType: 'well-known',
    })
    expect(output.join('')).toContain('Installation complete')
  })

  it('an unnamed member is probed with --list, then resolves to the one entry it added', async () => {
    const cwd = project({ older: wellKnownEntry('other.example') })
    const calls: string[][] = []
    const runner = wellKnownInstall(cwd, { 'anti-prose-slop': wellKnownEntry() }, calls)
    const result = await resolveMember('https://www.proseify.xyz', { cwd, runner })
    expect(result.ok, result.ok ? '' : result.error.message).toBe(true)
    if (result.ok) expect(result.data.skill).toBe('anti-prose-slop')
    expect(calls.map((a) => a.slice(2))).toEqual([
      ['add', 'https://www.proseify.xyz', '--list'],
      ['add', 'https://www.proseify.xyz', '--yes'],
    ])
  })

  it('an unchanged reinstall resolves to the only entry for the domain', async () => {
    const cwd = project({ 'anti-prose-slop': wellKnownEntry() })
    const runner = wellKnownInstall(cwd, { 'anti-prose-slop': wellKnownEntry() }, [])
    const result = await resolveMember('https://proseify.xyz', { cwd, runner })
    expect(result.ok, result.ok ? '' : result.error.message).toBe(true)
    if (result.ok) expect(result.data.skill).toBe('anti-prose-slop')
  })

  it('fails with RESOLVE_NO_LOCK_ENTRY when no well-known entry for the domain was written', async () => {
    const cwd = project()
    const runner = wellKnownInstall(cwd, { 'anti-prose-slop': { ...wellKnownEntry(), sourceType: 'github' } }, [])
    const result = await resolveMember('https://proseify.xyz@anti-prose-slop', { cwd, runner })
    expect(result).toMatchObject({ ok: false, error: { code: ErrorCodes.RESOLVE_NO_LOCK_ENTRY } })
  })

  it('a non-zero exit fails with RESOLVE_FAILED and keeps the human output', async () => {
    const cwd = project()
    const runner: CommandRunner = async () => ({
      ok: true,
      data: { exitCode: 1, stdout: 'No matching skills found for: nope\n', stderr: '' },
    })
    const result = await resolveMember('https://proseify.xyz@nope', { cwd, runner })
    expect(result).toMatchObject({
      ok: false,
      error: { code: ErrorCodes.RESOLVE_FAILED, data: { exitCode: 1, stderr: expect.stringContaining('No matching skills') } },
    })
  })

  it('locateMember matches an unnamed bare-domain member to its well-known lock entry', () => {
    const cwd = project({ 'anti-prose-slop': wellKnownEntry(), other: entry('proseify.xyz') })
    const result = locateMember('https://www.proseify.xyz/', { cwd })
    expect(result.ok, result.ok ? '' : result.error.message).toBe(true)
    if (result.ok) expect(result.data).toMatchObject({ skill: 'anti-prose-slop', sourceType: 'well-known' })
  })
})

describe('locateMember (finds already-installed skills)', () => {
  it('resolves a named locator to its installed folder and spec hash', () => {
    const cwd = project({ 'find-skills': entry('vercel-labs/agent-skills') })
    const result = locateMember('vercel-labs/skills@find-skills', { cwd })
    expect(result.ok, result.ok ? '' : result.error.message).toBe(true)
    if (!result.ok) return
    expect(result.data.skill).toBe('find-skills')
    expect(result.data.computedHash).toBe(specFolderHash(join(cwd, SKILLS_DIR, 'find-skills')))
    expect(result.data.sourceType).toBe('github')
  })

  it('resolves an unnamed locator via a unique source match', () => {
    const cwd = project({
      'find-skills': entry('vercel-labs/agent-skills'),
      unrelated: entry('someone/else'),
    })
    const result = locateMember('vercel-labs/agent-skills', { cwd })
    expect(result.ok, result.ok ? '' : result.error.message).toBe(true)
    if (result.ok) expect(result.data.skill).toBe('find-skills')
  })

  it('narrows same-source entries by pinned ref', () => {
    const cwd = project({ stable: entry('owner/repo', 'v1'), next: entry('owner/repo', 'v2') })
    const result = locateMember('owner/repo#v2', { cwd })
    expect(result.ok, result.ok ? '' : result.error.message).toBe(true)
    if (!result.ok) return
    expect(result.data.skill).toBe('next')
    expect(result.data.ref).toBe('v2')
  })

  it('rejects an unnamed locator matching several skills with the candidates listed', () => {
    const cwd = project({ alpha: entry('owner/repo'), beta: entry('owner/repo') })
    const result = locateMember('owner/repo', { cwd })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.code).toBe(ErrorCodes.RESOLVE_AMBIGUOUS)
    expect(result.error.message).toContain('alpha, beta')
    expect(result.error.data).toMatchObject({ candidates: ['alpha', 'beta'] })
  })

  it('fails an unnamed locator with zero source matches as MEMBER_NOT_INSTALLED', () => {
    const cwd = project({ unrelated: entry('someone/else') })
    const result = locateMember('owner/repo', { cwd })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe(ErrorCodes.MEMBER_NOT_INSTALLED)
  })

  it('fails when the locked skill has no folder on disk', () => {
    const cwd = project()
    writeLock(cwd, { ghost: entry('owner/repo') }) // lock entry, but no folder
    const result = locateMember('owner/repo', { cwd })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe(ErrorCodes.MEMBER_NOT_INSTALLED)
  })

  it('rejects an empty locator', () => {
    const result = locateMember('   ', { cwd: project() })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe(ErrorCodes.RESOLVE_FAILED)
  })
})

// SKI-168: upstream (skills@1.7.0) accepts any frontmatter name. It keys git installs in
// skills-lock.json by that raw name and installs into its sanitizeName folder.
describe('non-spec skill names (SKI-168)', () => {
  /** Lock key `name`, folder `folder` — the shape upstream leaves behind. */
  function upstreamProject(name: string, folder: string): string {
    const cwd = project()
    writeLock(cwd, { [name]: entry('owner/repo') })
    addFolder(cwd, folder)
    return cwd
  }

  it.each([
    ['owner/repo@My_Helper', 'My_Helper', 'my_helper'],
    ['owner/repo@my_helper', 'My_Helper', 'my_helper'],
    ['owner/repo@dotted.name', 'dotted.name', 'dotted.name'],
    ['owner/repo@my--skill', 'my--skill', 'my-skill'],
    ['owner/repo@Café Notes', 'Café Notes', 'caf-notes'],
    ['owner/repo@技能', '技能', 'unnamed-skill'],
  ])('locateMember finds %s via lock key %s and folder %s', (locator, name, folder) => {
    const cwd = upstreamProject(name, folder)
    const result = locateMember(locator, { cwd })
    expect(result.ok, result.ok ? '' : result.error.message).toBe(true)
    if (!result.ok) return
    expect(result.data).toMatchObject({ skill: folder, lockKey: name, sourceType: 'github' })
    expect(result.data.computedHash).toBe(specFolderHash(join(cwd, SKILLS_DIR, folder)))
  })

  it('locateMember resolves an unnamed member whose lock key is a non-spec name to its folder', () => {
    const cwd = upstreamProject('My_Helper', 'my_helper')
    const result = locateMember('owner/repo', { cwd })
    expect(result.ok, result.ok ? '' : result.error.message).toBe(true)
    if (result.ok) expect(result.data).toMatchObject({ skill: 'my_helper', lockKey: 'My_Helper' })
  })

  it('locateMember refuses a named member that installs into the reserved folder', () => {
    const result = locateMember('owner/repo@Skill-Sets', { cwd: project() })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe(ErrorCodes.RESERVED_NAME)
  })

  it('resolveMember passes the exact name and records the sanitized folder', async () => {
    const cwd = project()
    const calls: string[][] = []
    const runner: CommandRunner = async (_command, args) => {
      calls.push([...args])
      writeLock(cwd, { My_Helper: entry('owner/repo') })
      addFolder(cwd, 'my_helper')
      return {
        ok: true,
        data: { exitCode: 0, stdout: JSON.stringify([{ name: 'My_Helper', status: 'installed', security: null }]), stderr: '' },
      }
    }
    const result = await resolveMember('owner/repo@My_Helper', { cwd, runner })
    expect(result.ok, result.ok ? '' : result.error.message).toBe(true)
    if (!result.ok) return
    expect(calls).toHaveLength(1)
    expect(calls[0]!.slice(calls[0]!.indexOf('add'))).toEqual(['add', 'owner/repo', '--skill', 'My_Helper', '--yes', '--json'])
    expect(result.data).toMatchObject({ skill: 'my_helper', lockKey: 'My_Helper' })
    expect(result.data.computedHash).toBe(specFolderHash(join(cwd, SKILLS_DIR, 'my_helper')))
  })

  it('resolveMember refuses a named member that installs into the reserved folder before any spawn', async () => {
    const calls: string[][] = []
    const runner: CommandRunner = async (_command, args) => {
      calls.push([...args])
      return { ok: true, data: { exitCode: 0, stdout: '[]', stderr: '' } }
    }
    const result = await resolveMember('owner/repo@SKILL-SETS', { cwd: project(), runner })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe(ErrorCodes.RESERVED_NAME)
    expect(calls).toEqual([])
  })
})

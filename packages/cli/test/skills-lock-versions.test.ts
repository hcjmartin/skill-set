import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { ErrorCodes } from '../src/errors.ts'
import { specFolderHash } from '../src/hash.ts'
import { setPaths } from '../src/project.ts'
import { buildAddInvocation, buildListInvocation, buildRemoveInvocation, buildUpdateInvocation, runUpstream, SKILLS_DIR, type CommandRunner } from '../src/resolver.ts'
import { run } from '../src/run.ts'
import { installedSkillName } from '../src/skill-name.ts'
import { cmdAdd } from '../src/commands/add.ts'
import { cmdInit } from '../src/commands/init.ts'
import { cmdShare } from '../src/commands/share.ts'
import { cmdRemove } from '../src/commands/remove.ts'
import { createUi, type Writer } from '../src/ui.ts'

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return { ...fs, writeFileSync: vi.fn(fs.writeFileSync) }
})

// The fake below models the lock behaviour of the pinned skills@1.11.0 (read v1 and v2, always
// write v2, refuse anything newer) and of skills@1.7.0 (v1 only).
// Hash stand-ins only model the change of recipe; the compat suite checks real upstream hashes.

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
          const verified = existsSync(join(folder, 'SKILL.md')) && specFolderHash(folder) === entry.computedHash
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
    const hashOf = (folder: string): string => (version === '1.7.0' ? specFolderHash(folder) : v2Hash(folder))

    if (verb === 'add') {
      if (args.includes('--list')) return { ok: true, data: { exitCode: 0, stdout: '◇ Found 1 skill\n', stderr: '' } }
      const lock = read()
      if (typeof lock === 'string') return fail(lock)
      const sourceArg = args[3]!
      const at = sourceArg.lastIndexOf('#')
      const source = at > 0 ? sourceArg.slice(0, at) : sourceArg
      const ref = at > 0 ? sourceArg.slice(at + 1) : undefined
      const flag = args.indexOf('--skill')
      const skill = flag === -1 ? source.split('/').pop()! : args[flag + 1]!
      writeSkill(cwd, skill)
      lock.skills[skill] = {
        source,
        ...(ref === undefined ? {} : { ref }),
        ...(version === '1.7.0' ? {} : { commit: 'c'.repeat(40), computedHashScope: 'folder' }),
        skillPath: `skills/${skill}/SKILL.md`,
        sourceType: 'github',
        computedHash: hashOf(folderOf(cwd, skill)),
      }
      write(lock)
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
    const lock = readLock(cwd)
    expect(lock.version).toBe(2)
    expect(lock.skills.existing).toEqual(existing)
    expect(Object.keys(lock.skills).sort()).toEqual(['alpha', 'beta-repo', 'existing'])
    expect(lock.skills.alpha).toMatchObject({ commit: 'c'.repeat(40), source: 'hcjmartin/alpha-repo' })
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

  it('install leaves upstream’s version 2 migration intact and keeps every entry', async () => {
    await cli(cwd, up, ['init', 'kit', 'hcjmartin/alpha-repo@alpha', 'hcjmartin/beta-repo@beta'])
    const { code, err } = await cli(cwd, up, ['install', 'kit'])
    expect(code, err).toBe(0)
    const lock = readLock(cwd)
    expect(lock.version).toBe(2)
    expect(lock.skills['keep-me']).toEqual({ ...keepMe, computedHash: '' })
    expect(Object.keys(lock.skills).sort()).toEqual(['alpha', 'beta', 'keep-me'])
    for (const skill of ['alpha', 'beta']) {
      expect(lock.skills[skill]).toMatchObject({ commit: 'c'.repeat(40), computedHashScope: 'folder' })
      expect(lock.skills[skill]!.computedHash).toBe(v2Hash(folderOf(cwd, skill)))
    }
  })

  it('lock and verify read it', async () => {
    expect((await cli(cwd, up, ['lock', 'kit'])).code).toBe(0)
    const verified = await cli(cwd, up, ['verify', 'kit'])
    expect(verified.code, verified.err).toBe(0)
  })

  it('update leaves upstream’s version 2 hashes intact', async () => {
    const { code, err } = await cli(cwd, up, ['update', 'kit', '--yes'])
    expect(code, err).toBe(0)
    expect(verbs(up).at(-1)).toBe('update')
    const lock = readLock(cwd)
    expect(lock.version).toBe(2)
    expect(lock.skills['keep-me']).toEqual({ ...keepMe, computedHash: '' })
    expect(readFileSync(join(folderOf(cwd, 'alpha'), 'SKILL.md'), 'utf8')).toContain('Updated content.')
    expect(lock.skills.alpha!.computedHash).toBe(v2Hash(folderOf(cwd, 'alpha')))
  })

  it('remove leaves version 2 and drops only the removed skills', async () => {
    const { code, err } = await cli(cwd, up, ['remove', 'kit', '--yes'])
    expect(code, err).toBe(0)
    expect(verbs(up).at(-1)).toBe('remove')
    const lock = readLock(cwd)
    expect(lock.version).toBe(2)
    expect(lock.skills).toEqual({ 'keep-me': { ...keepMe, computedHash: '' } })
    expect(existsSync(folderOf(cwd, 'alpha'))).toBe(false)
    expect(existsSync(folderOf(cwd, 'keep-me'))).toBe(true)
  })
})

describe('a skills-lock.json newer than skill-set supports', () => {
  const v3 = `${JSON.stringify({ version: 3, generatedBy: 'skills@9.0.0', skills: { alpha: { origin: { url: 'x' } } } }, null, 2)}\n`

  /** Every file in the project by path, so "nothing changed" covers the lock, the skills and the set files. */
  function snapshot(dir: string): Record<string, string> {
    const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
    return Object.fromEntries(files.map((e) => [join(e.parentPath, e.name), readFileSync(join(e.parentPath, e.name), 'base64')]))
  }

  /** A project with an installed, locked set whose project lock a newer skills CLI then rewrote. */
  async function installed(): Promise<{ cwd: string; up: Upstream; before: Record<string, string> }> {
    const cwd = project()
    const up = upstream('1.11.0')
    await cli(cwd, up, ['init', 'kit', 'hcjmartin/alpha-repo@alpha'])
    expect((await cli(cwd, up, ['install', 'kit'])).code).toBe(0)
    expect((await cli(cwd, up, ['lock', 'kit'])).code).toBe(0)
    writeFileSync(lockPath(cwd), v3)
    writeFileSync(
      join(cwd, 'other.skill-set.json'),
      JSON.stringify({ name: 'other', version: '1.0.0', skills: ['hcjmartin/beta-repo@beta'] }),
    )
    up.calls.length = 0
    return { cwd, up, before: snapshot(cwd) }
  }

  // `add` reads its manifest from the project directory; every other command names the installed set.
  const affected: Array<[string, (cwd: string) => string[]]> = [
    ['add', (cwd) => ['add', join(cwd, 'other.skill-set.json')]],
    ['add --dry-run', (cwd) => ['add', join(cwd, 'other.skill-set.json'), '--dry-run']],
    ['install', () => ['install', 'kit']],
    ['install --dry-run', () => ['install', 'kit', '--dry-run']],
    ['install -- --no-lockfile', () => ['install', 'kit', '--', '--no-lockfile']],
    ['update', () => ['update', 'kit']],
    ['remove', () => ['remove', 'kit']],
    ['lock', () => ['lock', 'kit']],
    ['verify', () => ['verify', 'kit']],
    ['verify --frozen, every set', () => ['verify', '--frozen']],
    ['share', () => ['share', 'kit']],
    ['share --manifest', (cwd) => ['share', '--manifest', join(cwd, 'other.skill-set.json')]],
    ['build', () => ['build']],
    ['build --lock', () => ['build', 'kit', '--lock']],
    ['init, accepting the install', () => ['init', 'fresh', 'hcjmartin/beta-repo@beta']],
  ]

  it.each(affected)('%s stops before spawning or changing anything', async (_name, argv) => {
    const { cwd, up, before } = await installed()

    const { code, out } = await cli(cwd, up, ['--json', '--yes', ...argv(cwd)])

    expect(code).toBe(1)
    const { ok, error } = JSON.parse(out) as { ok: boolean; error: { code: string; message: string; hint: string; data: unknown } }
    expect(ok).toBe(false)
    expect(error.code).toBe(ErrorCodes.LOCK_VERSION)
    expect(error.data).toEqual({ found: 3, supported: [1, 2] })
    expect(error.message).toContain('skills-lock.json is version 3')
    expect(error.message).toContain('up to 2')
    expect(error.message).toContain('Nothing was changed')
    expect(error.hint).toContain('Update skill-set')
    expect(up.calls).toEqual([])
    expect(snapshot(cwd)).toEqual(before)
  })

  const refusal = { ok: false, error: { code: ErrorCodes.LOCK_VERSION, data: { found: 3, supported: [1, 2] } } }

  it.each(['add', 'init', 'share', 'remove set only', 'remove with skills'] as const)('stops %s when the lock changes during confirmation', async (action) => {
    const { cwd, up } = await installed()
    writeFileSync(lockPath(cwd), JSON.stringify({ version: 2, skills: { alpha: {
      source: 'hcjmartin/alpha-repo', sourceType: 'github', computedHash: 'a'.repeat(64),
    } } }))
    const before = snapshot(cwd)
    const ui = createUi({ yes: false, json: true })
    let prompts = 0
    ui.confirm = async () => {
      prompts++
      if (!action.startsWith('remove') || prompts === 2) writeFileSync(lockPath(cwd), v3)
      return { ok: true, data: prompts === 1 || action === 'remove with skills' }
    }
    const ctx = { cwd, ui, runner: up.runner, passthrough: [], dryRun: false }
    const commands = {
      add: () => cmdAdd([join(cwd, 'other.skill-set.json')], ctx),
      init: () => cmdInit(['fresh', 'a/b@beta'], ctx),
      share: () => cmdShare(['kit'], ctx),
      'remove set only': () => cmdRemove(['kit'], ctx),
      'remove with skills': () => cmdRemove(['kit'], ctx),
    }
    const result = await commands[action]()
    expect(result).toMatchObject(refusal)
    expect(up.calls).toEqual([])
    expect(snapshot(cwd)).toEqual({ ...before, [lockPath(cwd)]: Buffer.from(v3).toString('base64') })
  })

  it('leaves the newer project lock and installed files intact when staged verification fails', async () => {
    const cwd = project()
    const up = upstream('1.11.0')
    writeSkill(cwd, 'alpha')
    const source = join(cwd, 'kit.skill-set.json')
    writeFileSync(source, JSON.stringify({ name: 'kit', version: '1.0.0', skills: ['a/repo@alpha', 'b/repo@beta'] }))
    const replacement = JSON.stringify({ version: 3, skills: { beta: { future: true } } })
    let before: Record<string, string> | undefined
    const runner: CommandRunner = async (command, args, opts) => {
      if (opts?.cwd === cwd) return up.runner(command, args, opts)
      writeFileSync(lockPath(cwd), replacement)
      before = snapshot(cwd)
      return { ok: true, data: { exitCode: 1, stdout: '', stderr: 'staging failed' } }
    }
    const result = await cli(cwd, { runner, calls: up.calls }, ['--json', '--yes', 'add', source, '--hash', 'sha256:' + '0'.repeat(64)])
    expect(JSON.parse(result.out)).toMatchObject(refusal)
    expect(result.out).not.toContain('Nothing was changed')
    expect(existsSync(folderOf(cwd, 'beta'))).toBe(true)
    expect(snapshot(cwd)).toEqual(before)
  })

  it('prints the message and the fix once for humans', async () => {
    const { cwd, up } = await installed()
    const { code, err } = await cli(cwd, up, ['install', 'kit'])
    expect(code).toBe(1)
    expect(err.split('skills-lock.json is version 3')).toHaveLength(2)
    expect(err).toContain('Update skill-set')
  })

  it('add stops before it fetches the manifest', async () => {
    const { cwd, up } = await installed()
    const fetched: string[] = []
    const sink: Writer = { write: () => true }
    const code = await run(['add', 'https://skill-sets.md/sets/other', '--yes'], {
      cwd,
      runner: up.runner,
      interactive: false,
      stdout: sink,
      stderr: sink,
      fetcher: async (url) => {
        fetched.push(url)
        return { ok: true, data: '' }
      },
    })
    expect(code).toBe(1)
    expect(fetched).toEqual([])
  })

  it('init still creates a set when the install is not accepted', async () => {
    const cwd = project()
    writeFileSync(lockPath(cwd), v3)
    const up = upstream('1.11.0')

    const { code, err } = await cli(cwd, up, ['init', 'kit', 'hcjmartin/alpha-repo@alpha'])

    expect(code, err).toBe(0)
    expect(existsSync(setPaths(cwd, 'kit').manifest)).toBe(true)
    expect(up.calls).toEqual([])
    expect(readFileSync(lockPath(cwd), 'utf8')).toBe(v3)
  })

  it.each([['init --dry-run', ['init', 'kit', 'a/b@c', '--dry-run']], ['build with no sets', ['build']], ['verify with no sets', ['verify']], ['trust --list', ['trust', '--list']], ['report', ['report', '--security']]])(
    '%s does not use the lock and still works',
    async (_name, argv) => {
      const cwd = project()
      writeFileSync(lockPath(cwd), v3)
      const { code, err } = await cli(cwd, upstream('1.11.0'), argv)
      expect(code, err).toBe(0)
      expect(readFileSync(lockPath(cwd), 'utf8')).toBe(v3)
    },
  )

  it.each([buildAddInvocation('a/b@c'), buildListInvocation('a/b'), buildUpdateInvocation(['c']), buildRemoveInvocation(['c'])])(
    'no upstream spawn is possible, even for a lock that turns up after the command started ($args)',
    async (invocation) => {
      const cwd = project()
      writeFileSync(lockPath(cwd), v3)
      const up = upstream('1.11.0')
      const result = await runUpstream(invocation, { cwd, capture: true, runner: up.runner })
      expect(result).toMatchObject({ ok: false, error: { code: ErrorCodes.LOCK_VERSION, data: { found: 3 } } })
      expect(up.calls).toEqual([])
    },
  )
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
    const recorded = readFileSync(setPaths(cwd, 'kit').lock, 'utf8')
    expect((await cli(cwd, older, ['verify', 'kit', '--frozen'])).code).toBe(0)

    // The user runs a current `npx skills add` directly; upstream migrates the lock to version 2.
    const current = upstream('1.11.0')
    await current.runner('npx', ['-y', 'skills@1.11.0', 'add', 'someone/gamma-repo', '--skill', 'gamma', '--yes'], { cwd })
    expect(readLock(cwd).version).toBe(2)
    expect((await cli(cwd, current, ['verify', 'kit', '--frozen'])).code).toBe(0)
    expect((await cli(cwd, current, ['lock', 'kit'])).code).toBe(0)
    expect(readFileSync(setPaths(cwd, 'kit').lock, 'utf8')).toBe(recorded)

    const { code, err } = await cli(cwd, current, ['install', 'kit'])
    expect(code, err).toBe(0)
    const lock = readLock(cwd)
    expect(lock.version).toBe(2)
    expect(Object.keys(lock.skills).sort()).toEqual(['alpha', 'beta', 'gamma'])
    const verified = await cli(cwd, current, ['verify', 'kit'])
    expect(verified.code, verified.err).toBe(0)
  })
})

describe('upstream owns known project locks', () => {
  const invocations = [buildAddInvocation('hcjmartin/alpha-repo@alpha'), buildUpdateInvocation(['alpha']), buildRemoveInvocation(['alpha'])]

  it.each([undefined, 1, 2])('does not create or rewrite version %s when add, update and remove leave it alone', async (version) => {
    const cwd = project()
    const original = version === undefined ? undefined : `{"version":${version}, "extra":{"keep":true}, "skills":{}}\n\n`
    if (original !== undefined) writeFileSync(lockPath(cwd), original)
    const runner: CommandRunner = async () => ({ ok: true, data: { exitCode: 0, stdout: '', stderr: '' } })
    for (const invocation of invocations) {
      expect((await runUpstream(invocation, { cwd, capture: true, runner })).ok).toBe(true)
      expect(existsSync(lockPath(cwd))).toBe(original !== undefined)
      if (original !== undefined) expect(readFileSync(lockPath(cwd), 'utf8')).toBe(original)
    }
  })

  it.each([1, 2])('install, update and remove never write a version %i lock when upstream does not', async (version) => {
    const cwd = project()
    const old = upstream('1.7.0')
    await cli(cwd, old, ['init', 'kit', 'hcjmartin/alpha-repo@alpha'])
    expect((await cli(cwd, old, ['install', 'kit'])).code).toBe(0)
    const original = JSON.stringify({ ...readLock(cwd), version, future: { untouched: true } }) + '\n\n'
    writeFileSync(lockPath(cwd), original)
    const up: Upstream = {
      calls: [],
      runner: async (command, args) => {
        up.calls.push([command, ...args])
        return { ok: true, data: { exitCode: 0, stdout: JSON.stringify([{ name: 'alpha', status: 'installed', source: 'hcjmartin/alpha-repo', security: null }]), stderr: '' } }
      },
    }
    const writes = vi.mocked(writeFileSync)
    writes.mockClear()
    try {
      for (const verb of ['install', 'update', 'remove']) {
        const result = await cli(cwd, up, [verb, 'kit', '--yes'])
        expect(result.code, result.err).toBe(0)
        expect(readFileSync(lockPath(cwd), 'utf8')).toBe(original)
      }
      expect(verbs(up)).toEqual(['add', 'update', 'remove'])
      expect(writes.mock.calls.filter(([path]) => path === lockPath(cwd))).toEqual([])
    } finally {
      writes.mockClear()
    }
  })

  it.each(invocations)('preserves the exact version 2 bytes written by $args', async (invocation) => {
    const cwd = project()
    writeFileSync(lockPath(cwd), '{"version":1,"skills":{}}')
    const migrated = '{ "skills": { "alpha": { "commit": "abc", "computedHashScope": "folder", "computedHash": "", "future": true } }, "version": 2, "extra": [1,2] }\n\n'
    const runner: CommandRunner = async () => {
      writeFileSync(lockPath(cwd), migrated)
      return { ok: true, data: { exitCode: 0, stdout: '', stderr: '' } }
    }
    expect((await runUpstream(invocation, { cwd, capture: true, runner })).ok).toBe(true)
    expect(readFileSync(lockPath(cwd), 'utf8')).toBe(migrated)
  })

  it('does not recreate a known lock deleted by upstream', async () => {
    const cwd = project()
    writeFileSync(lockPath(cwd), '{"version":1,"skills":{}}')
    const runner: CommandRunner = async () => {
      rmSync(lockPath(cwd))
      return { ok: true, data: { exitCode: 0, stdout: '', stderr: '' } }
    }
    await runUpstream(buildRemoveInvocation(['alpha']), { cwd, capture: true, runner })
    expect(existsSync(lockPath(cwd))).toBe(false)
  })
})

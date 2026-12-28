import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_DIRECTORY, expandAddSource } from '../src/commands/add.ts'
import { INDEX_FILENAME } from '../src/generate.ts'
import { setHash } from '../src/hash.ts'
import { createSetLock, parseSetLock, serializeSetLock } from '../src/lock.ts'
import { progressEventSchema, UPSTREAM_TAIL_BYTES } from '../src/progress.ts'
import { SETS_DIR } from '../src/project.ts'
import { SKILLS_BIN_ENV, SKILLS_DIR, type CommandRunner } from '../src/resolver.ts'
import { run, type RunOverrides } from '../src/run.ts'
import { CONFIG_DIR_ENV, saveTrustStore, TRUST_STORE_FILENAME } from '../src/trust.ts'
import type { Writer } from '../src/ui.ts'

// End-to-end command tests over real tmp projects, hermetic via a stateful fake of the
// pinned upstream CLI: add installs a folder + lock entry, update rewrites content,
// remove deletes both. Every spawn is captured for invocation asserts.

const dirs: string[] = []
afterAll(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function project(): string {
  const cwd = mkdtempSync(join(tmpdir(), 'skill-set-cli-'))
  dirs.push(cwd)
  return cwd
}

interface FakeSkills {
  runner: CommandRunner
  calls: string[][]
  captureFlags: Array<boolean | undefined>
}

/** skills@1.11.0 sanitizeName for ASCII names, copied rather than imported: the folder a raw skill name installs into. */
function upstreamFolder(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9._]+/g, '-').replace(/^[.-]+|[.-]+$/g, '').substring(0, 255) || 'unnamed-skill'
}

function fakeSkills(cwd: string, fixture: { security?: Record<string, unknown> } = {}): FakeSkills {
  const calls: string[][] = []
  const captureFlags: Array<boolean | undefined> = []
  const ok = { ok: true as const, data: { exitCode: 0, stdout: '', stderr: '' } }

  const runner: CommandRunner = async (command, args, opts) => {
    calls.push([command, ...args])
    captureFlags.push(opts?.capture)
    const runCwd = opts?.cwd ?? cwd
    const runLockPath = join(runCwd, 'skills-lock.json')
    const readRunLock = (): { version: number; skills: Record<string, Record<string, string>> } =>
      existsSync(runLockPath)
        ? (JSON.parse(readFileSync(runLockPath, 'utf8')) as ReturnType<typeof readRunLock>)
        : { version: 1, skills: {} }
    const writeRunLock = (lock: unknown): void => writeFileSync(runLockPath, `${JSON.stringify(lock, null, 2)}\n`)
    const verb = args[2]
    if (verb === 'add') {
      if (args.includes('--list')) {
        return { ok: true, data: { exitCode: 0, stdout: '◇ Found 1 skill\n', stderr: '' } }
      }
      const sourceArg = args[3]!
      const hashAt = sourceArg.lastIndexOf('#')
      const source = hashAt > 0 ? sourceArg.slice(0, hashAt) : sourceArg
      const ref = hashAt > 0 ? sourceArg.slice(hashAt + 1) : undefined
      const skillFlag = args.indexOf('--skill')
      const skill = skillFlag === -1 ? source.split('/').pop()! : args[skillFlag + 1]!
      // Like upstream: the lock is keyed by the raw name, the folder is its sanitized form.
      const folder = join(runCwd, SKILLS_DIR, upstreamFolder(skill))
      // Like the real upstream: the skill folder is owned wholesale and overwritten on install.
      rmSync(folder, { recursive: true, force: true })
      mkdirSync(folder, { recursive: true })
      writeFileSync(
        join(folder, 'SKILL.md'),
        `---\nname: ${skill}\ndescription: "Does ${skill} things. Use when ${skill} work comes up."\n---\n\nBody of ${skill}.\n`,
      )
      const lock = readRunLock()
      lock.skills[skill] = { source, sourceType: 'github', computedHash: 'f'.repeat(64), ...(ref === undefined ? {} : { ref }) }
      writeRunLock(lock)
      const security = fixture.security?.[skill] ?? (skill === 'beta-repo'
        ? { gen: 'safe', socket: '2 alerts', snyk: 'medium', details: 'https://skills.sh/example' }
        : { gen: 'safe', socket: '0 alerts', snyk: 'no issues', details: 'https://skills.sh/example' })
      return {
        ok: true,
        data: {
          exitCode: 0,
          stdout: `${JSON.stringify([{ name: skill, status: 'installed', source, ref: ref ?? null, security }], null, 2)}\n`,
          stderr: ['Resolving source', 'Finding skills', 'Checking agents', 'Installing files', 'Updating lock', `Installed ${skill}`].join('\n'),
        },
      }
    }
    if (verb === 'update') {
      // Upstream update matches lock keys case-insensitively and nothing else.
      const keys = Object.keys(readRunLock().skills)
      for (const skill of args.slice(3).filter((a) => !a.startsWith('-'))) {
        const key = keys.find((k) => k.toLowerCase() === skill.toLowerCase())
        if (key !== undefined) appendFileSync(join(runCwd, SKILLS_DIR, upstreamFolder(key), 'SKILL.md'), '\nUpdated content.\n')
      }
      return ok
    }
    if (verb === 'remove') {
      // Upstream remove matches folders and lock keys by their sanitized form.
      const lock = readRunLock()
      for (const skill of args.slice(3).filter((a) => !a.startsWith('-'))) {
        rmSync(join(runCwd, SKILLS_DIR, upstreamFolder(skill)), { recursive: true, force: true })
        for (const key of Object.keys(lock.skills)) if (upstreamFolder(key) === upstreamFolder(skill)) delete lock.skills[key]
      }
      writeRunLock(lock)
      return ok
    }
    return { ok: true, data: { exitCode: 2, stdout: '', stderr: '' } }
  }
  return { runner, calls, captureFlags }
}

interface CliResult {
  code: number
  out: string
  err: string
}

async function cli(cwd: string, fake: FakeSkills, argv: string[], extra: Partial<RunOverrides> = {}): Promise<CliResult> {
  let out = ''
  let err = ''
  const stdout: Writer = { write: (s: string) => (out += s) }
  const stderr: Writer = { write: (s: string) => (err += s) }
  const code = await run(argv, {
    cwd,
    runner: fake.runner,
    interactive: false,
    ci: false,
    stdout,
    stderr,
    ...extra,
  })
  return { code, out, err }
}

describe('authoring round-trip: init → install → lock → build → verify → drift → update', () => {
  const cwd = project()
  const fake = fakeSkills(cwd)
  const setDir = join(cwd, SETS_DIR, 'my-tools')

  it('init scaffolds the manifest', async () => {
    const { code, out } = await cli(cwd, fake, ['init', 'my-tools', 'hcjmartin/alpha-repo@alpha', 'hcjmartin/beta-repo'])
    expect(code).toBe(0)
    expect(out).toContain('Creating skill-set "my-tools"')
    expect(out).toContain(`install the set's skills with "skill-set install my-tools"`)
    const manifest = JSON.parse(readFileSync(join(setDir, 'my-tools.skill-set.json'), 'utf8')) as { skills: string[] }
    expect(manifest.skills).toEqual(['hcjmartin/alpha-repo@alpha', 'hcjmartin/beta-repo'])
  })

  it('init alone generates nothing beyond the manifest — the install offer was declined', () => {
    expect(existsSync(join(setDir, 'SKILL-SET.md'))).toBe(false)
    expect(existsSync(join(cwd, SETS_DIR, INDEX_FILENAME))).toBe(false)
  })

  it('init --yes installs the skills and generates the set files in one pass', async () => {
    const other = project()
    const otherFake = fakeSkills(other)
    const { code, out } = await cli(other, otherFake, ['init', 'quick', 'hcjmartin/alpha-repo@alpha', '--yes'])
    expect(code).toBe(0)
    expect(out).toContain('1 installed, 0 skipped, 0 failed')
    const page = readFileSync(join(other, SETS_DIR, 'quick', 'SKILL-SET.md'), 'utf8')
    expect(page).toContain('Does alpha things. Use when alpha work comes up.')
    expect(existsSync(join(other, SETS_DIR, INDEX_FILENAME))).toBe(true)
  })

  it('init refuses to overwrite an existing set', async () => {
    const { code, err } = await cli(cwd, fake, ['init', 'my-tools', 'hcjmartin/other-repo@other'])
    expect(code).toBe(1)
    expect(err).toContain('already exists')
  })

  it('install resolves every member through the pinned upstream', async () => {
    const { code, out } = await cli(cwd, fake, ['install', 'my-tools'])
    expect(code).toBe(0)
    expect(out).toContain('Installing local skill-set "my-tools"')
    expect(out).toContain('2 skills in set "my-tools":')
    expect(out).toContain('2 installed, 0 skipped, 0 failed')
    expect(out).toContain('Audit:')
    expect(out).toContain('✓ 4 checks passed')
    expect(out).toContain('! 2 warnings')
    expect(out).toContain('beta-repo — Socket: 2 alerts')
    expect(out).toContain('beta-repo — Snyk: medium')
    expect(out).not.toContain('alpha — Gen: safe')
    expect(existsSync(join(cwd, SKILLS_DIR, 'alpha'))).toBe(true)
    expect(existsSync(join(cwd, SKILLS_DIR, 'beta-repo'))).toBe(true)
    // Named member forwards --skill; both spawns are the pinned invocation.
    expect(fake.calls[0]).toEqual(['npx', '-y', 'skills@1.11.0', 'add', 'hcjmartin/alpha-repo', '--skill', 'alpha', '--yes', '--json', '-p'])
    expect(fake.calls[1]).toEqual(['npx', '-y', 'skills@1.11.0', 'add', 'hcjmartin/beta-repo', '--list'])
    expect(fake.calls[2]).toEqual(['npx', '-y', 'skills@1.11.0', 'add', 'hcjmartin/beta-repo', '--yes', '--json', '-p'])
    expect(out.split('\n').filter((line) => line.startsWith('running:'))).toEqual(fake.calls.map((call) => `running: ${call.join(' ')}`))
  })

  it('lock records the installed content', async () => {
    const { code } = await cli(cwd, fake, ['lock', 'my-tools'])
    expect(code).toBe(0)
    const lock = parseSetLock(readFileSync(join(setDir, 'my-tools.skill-set.lock.json'), 'utf8'))
    expect(lock.ok).toBe(true)
    if (lock.ok) expect(Object.keys(lock.data.skills)).toHaveLength(2)
  })

  it('a second install skips every lock-satisfied member without spawning', async () => {
    const spawnsBefore = fake.calls.length
    const { code, out } = await cli(cwd, fake, ['install', 'my-tools'])
    expect(code).toBe(0)
    expect(out).toContain('installed content verified against the lock — skipping')
    expect(out).toContain('0 installed, 2 skipped, 0 failed')
    expect(fake.calls.length).toBe(spawnsBefore)
  })

  it('build writes the discovery page and the index, reusing member descriptions', async () => {
    const { code } = await cli(cwd, fake, ['build'])
    expect(code).toBe(0)
    const page = readFileSync(join(setDir, 'SKILL-SET.md'), 'utf8')
    expect(page).toContain('| `alpha` | Does alpha things. Use when alpha work comes up. |')
    expect(page).toContain('Locked at set version 0.1.0.')
    const index = JSON.parse(readFileSync(join(cwd, SETS_DIR, INDEX_FILENAME), 'utf8')) as { sets: Record<string, unknown> }
    expect(Object.keys(index.sets)).toEqual(['my-tools'])
  })

  it('verify passes with and without --frozen while content matches the lock, spawning nothing', async () => {
    const spawnsBefore = fake.calls.length
    expect((await cli(cwd, fake, ['verify', 'my-tools'])).code).toBe(0)
    expect((await cli(cwd, fake, ['verify', 'my-tools', '--frozen'])).code).toBe(0)
    expect(fake.calls.length).toBe(spawnsBefore)
  })

  it('verify names every drifted member and exits 3, by default and under --frozen', async () => {
    appendFileSync(join(cwd, SKILLS_DIR, 'alpha', 'SKILL.md'), 'tampered\n')
    const spawnsBefore = fake.calls.length
    const { code, err } = await cli(cwd, fake, ['verify', 'my-tools'])
    expect(code).toBe(3)
    expect(err).toContain('hcjmartin/alpha-repo@alpha')
    expect(err).toContain('content drifted — expected')
    expect((await cli(cwd, fake, ['verify', 'my-tools', '--frozen'])).code).toBe(3)
    // Content verification is local hashing only — never a wrapped-CLI spawn.
    expect(fake.calls.length).toBe(spawnsBefore)
  })

  it('verify behaves identically in and out of CI', async () => {
    expect((await cli(cwd, fake, ['verify', 'my-tools'], { ci: true })).code).toBe(3)
    expect((await cli(cwd, fake, ['verify', 'my-tools'], { ci: false })).code).toBe(3)
    // --no-frozen is gone: lock verification is the only default, so the escape hatch is meaningless.
    expect((await cli(cwd, fake, ['verify', 'my-tools', '--no-frozen'])).code).toBe(2)
  })

  it('update delegates to the pinned upstream and re-locks', async () => {
    const before = parseSetLock(readFileSync(join(setDir, 'my-tools.skill-set.lock.json'), 'utf8'))
    const { code, out } = await cli(cwd, fake, ['update', 'my-tools'])
    expect(code).toBe(0)
    expect(out).toContain('hcjmartin/alpha-repo@alpha → alpha')
    expect(out).toContain('hcjmartin/beta-repo → beta-repo')
    expect(out).toContain('mutation boundary: npx -y skills@1.11.0 update alpha beta-repo -p --yes')
    expect(fake.calls.at(-1)).toEqual(['npx', '-y', 'skills@1.11.0', 'update', 'alpha', 'beta-repo', '-p', '--yes'])
    const after = parseSetLock(readFileSync(join(setDir, 'my-tools.skill-set.lock.json'), 'utf8'))
    expect(before.ok && after.ok && before.data.setHash !== after.data.setHash).toBe(true)
    // The re-lock accepted the updated bytes, so frozen verify is green again.
    expect((await cli(cwd, fake, ['verify', 'my-tools', '--frozen'])).code).toBe(0)
  })

  it('passthrough args after -- reach the upstream spawn verbatim', async () => {
    const other = project()
    const otherFake = fakeSkills(other)
    await cli(other, otherFake, ['init', 'p', 'hcjmartin/x-repo@x'])
    await cli(other, otherFake, ['install', 'p', '--', '--verbose'])
    expect(otherFake.calls[0]).toEqual(['npx', '-y', 'skills@1.11.0', 'add', 'hcjmartin/x-repo', '--skill', 'x', '--yes', '--json', '-p', '--verbose'])
  })

  it('our own flags after -- forward to upstream instead of switching our modes', async () => {
    const other = project()
    const otherFake = fakeSkills(other)
    await cli(other, otherFake, ['init', 'q', 'hcjmartin/y-repo@y'])
    const { code, out } = await cli(other, otherFake, ['install', 'q', '--', '--json', '--help'])
    expect(code).toBe(0)
    // Human install output: no help screen, no JSON envelope — the flags belong to the child.
    expect(out).toContain('Installing local skill-set "q"')
    expect(out).not.toContain('Usage: skill-set')
    expect(out.trimStart().startsWith('{')).toBe(false)
    expect(otherFake.calls[0]).toEqual([
      'npx', '-y', 'skills@1.11.0', 'add', 'hcjmartin/y-repo', '--skill', 'y', '--yes', '--json', '-p', '--json', '--help',
    ])
  })
})

describe('a member skill named outside the spec pattern (SKI-168)', () => {
  const cwd = project()
  const fake = fakeSkills(cwd)
  const setDir = join(cwd, SETS_DIR, 'helpers')

  it('install passes the exact name to upstream and installs into the sanitized folder', async () => {
    expect((await cli(cwd, fake, ['init', 'helpers', 'hcjmartin/helper-repo@My_Helper', 'hcjmartin/alpha-repo@alpha'])).code).toBe(0)
    const { code, out } = await cli(cwd, fake, ['install', 'helpers'])
    expect(code).toBe(0)
    expect(out).toContain('2 installed, 0 skipped, 0 failed')
    expect(out).toContain('hcjmartin/helper-repo@My_Helper (source hcjmartin/helper-repo)')
    expect(fake.calls[0]).toEqual(['npx', '-y', 'skills@1.11.0', 'add', 'hcjmartin/helper-repo', '--skill', 'My_Helper', '--yes', '--json', '-p'])
    expect(existsSync(join(cwd, SKILLS_DIR, 'my_helper', 'SKILL.md'))).toBe(true)
    const upstreamLock = JSON.parse(readFileSync(join(cwd, 'skills-lock.json'), 'utf8')) as { skills: Record<string, unknown> }
    expect(Object.keys(upstreamLock.skills).sort()).toEqual(['My_Helper', 'alpha'])
  })

  it('lock records the installed folder name, and verify passes', async () => {
    expect((await cli(cwd, fake, ['lock', 'helpers'])).code).toBe(0)
    const lock = parseSetLock(readFileSync(join(setDir, 'helpers.skill-set.lock.json'), 'utf8'))
    expect(lock.ok, lock.ok ? '' : lock.error.message).toBe(true)
    if (lock.ok) expect(lock.data.skills['hcjmartin/helper-repo@My_Helper']?.skill).toBe('my_helper')
    const spawnsBefore = fake.calls.length
    expect((await cli(cwd, fake, ['verify', 'helpers', '--frozen'])).code).toBe(0)
    expect(fake.calls.length).toBe(spawnsBefore)
  })

  it('a second install skips the lock-satisfied member', async () => {
    const spawnsBefore = fake.calls.length
    const { code, out } = await cli(cwd, fake, ['install', 'helpers'])
    expect(code).toBe(0)
    expect(out).toContain('0 installed, 2 skipped, 0 failed')
    expect(fake.calls.length).toBe(spawnsBefore)
  })

  it('verify reports drift in the sanitized folder', async () => {
    appendFileSync(join(cwd, SKILLS_DIR, 'my_helper', 'SKILL.md'), 'tampered\n')
    const { code, err } = await cli(cwd, fake, ['verify', 'helpers'])
    expect(code).toBe(3)
    expect(err).toContain('hcjmartin/helper-repo@My_Helper (skill my_helper): content drifted')
  })

  it('update passes the upstream lock key and re-locks', async () => {
    const { code } = await cli(cwd, fake, ['update', 'helpers', '--yes'])
    expect(code).toBe(0)
    expect(fake.calls.at(-1)).toEqual(['npx', '-y', 'skills@1.11.0', 'update', 'My_Helper', 'alpha', '-p', '--yes'])
    expect((await cli(cwd, fake, ['verify', 'helpers', '--frozen'])).code).toBe(0)
  })

  it('remove keeps a skill another set names with different case, and removes the rest', async () => {
    expect((await cli(cwd, fake, ['init', 'other', 'hcjmartin/helper-repo@my_helper'])).code).toBe(0)
    const { code, out } = await cli(cwd, fake, ['remove', 'helpers', '--yes'])
    expect(code).toBe(0)
    expect(out).toContain('kept my_helper: shared with another set')
    expect(existsSync(join(cwd, SKILLS_DIR, 'my_helper'))).toBe(true)
    expect(existsSync(join(cwd, SKILLS_DIR, 'alpha'))).toBe(false)
  })
})

describe('update confirmation', () => {
  async function prepare(cwd: string, fake: FakeSkills): Promise<void> {
    await cli(cwd, fake, ['init', 'u', 'hcjmartin/alpha-repo@alpha', '--yes'])
    await cli(cwd, fake, ['lock', 'u'])
  }

  it('interactive decline stops at the displayed mutation boundary without spawning or changing files', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    await prepare(cwd, fake)
    const skillPath = join(cwd, SKILLS_DIR, 'alpha', 'SKILL.md')
    const lockPath = join(cwd, SETS_DIR, 'u', 'u.skill-set.lock.json')
    const skillBefore = readFileSync(skillPath, 'utf8')
    const lockBefore = readFileSync(lockPath, 'utf8')
    const spawnsBefore = fake.calls.length

    const { code, out } = await cli(cwd, fake, ['update', 'u'], { interactive: true, confirmAnswers: [false] })

    expect(code).toBe(0)
    expect(out).toContain('Update plan for skill-set "u"')
    expect(out).toContain('hcjmartin/alpha-repo@alpha → alpha')
    expect(out).toContain('mutation boundary: npx -y skills@1.11.0 update alpha -p --yes')
    expect(out).toContain('Aborted — no skills updated, no files changed.')
    expect(fake.calls).toHaveLength(spawnsBefore)
    expect(readFileSync(skillPath, 'utf8')).toBe(skillBefore)
    expect(readFileSync(lockPath, 'utf8')).toBe(lockBefore)
  })

  it('interactive acceptance invokes the existing update flow', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    await prepare(cwd, fake)
    const spawnsBefore = fake.calls.length

    const { code } = await cli(cwd, fake, ['update', 'u'], { interactive: true, confirmAnswers: [true] })

    expect(code).toBe(0)
    expect(fake.calls.slice(spawnsBefore)).toEqual([
      ['npx', '-y', 'skills@1.11.0', 'update', 'alpha', '-p', '--yes'],
    ])
  })

  it('--yes bypasses an interactive decline answer', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    await prepare(cwd, fake)
    const spawnsBefore = fake.calls.length

    const { code } = await cli(cwd, fake, ['update', 'u', '--yes'], {
      interactive: true,
      confirmAnswers: [false],
    })

    expect(code).toBe(0)
    expect(fake.calls.slice(spawnsBefore)).toEqual([
      ['npx', '-y', 'skills@1.11.0', 'update', 'alpha', '-p', '--yes'],
    ])
  })

  it('--json preserves non-interactive execution and returns one structured result', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    await prepare(cwd, fake)
    const spawnsBefore = fake.calls.length

    // JSON remains prompt-free even when the underlying terminal is interactive.
    const { code, out } = await cli(cwd, fake, ['update', 'u', '--json'], { interactive: true })

    expect(code).toBe(0)
    const envelope = JSON.parse(out) as { ok: boolean; command: string; data: { updated: string[] } }
    expect(envelope).toMatchObject({ ok: true, command: 'update', data: { updated: ['alpha'] } })
    expect(fake.calls.slice(spawnsBefore)).toEqual([
      ['npx', '-y', 'skills@1.11.0', 'update', 'alpha', '-p', '--yes'],
    ])
  })
})

describe('cross-set conflicts', () => {
  it('two sets pinning one source differently abort install with exit 4', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    await cli(cwd, fake, ['init', 'one', 'hcjmartin/shared-repo@tool#v1'])
    await cli(cwd, fake, ['init', 'two', 'hcjmartin/shared-repo@tool#v2'])
    const { code, err } = await cli(cwd, fake, ['install', 'one'])
    expect(code).toBe(4)
    expect(err).toContain('pinned differently across sets')
    expect(err).toContain('"one" pins v1')
    expect(err).toContain('"two" pins v2')
    expect(fake.calls).toHaveLength(0)
  })
})

describe('remove', () => {
  const url = 'https://skill-set.md/kit.skill-set.json'
  const kitManifest = `${JSON.stringify(
    { name: 'kit', version: '1.0.0', description: 'A kit.', skills: ['hcjmartin/gamma-repo@gamma'] },
    null,
    2,
  )}\n`
  const fetcher = async (u: string) =>
    u === url ? { ok: true as const, data: kitManifest } : { ok: false as const, error: new Error('unexpected url') as never }

  it('needs confirmation, honours --yes end to end, and reference-counts shared skills', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    await cli(cwd, fake, ['init', 'one', 'hcjmartin/alpha-repo@alpha', 'hcjmartin/beta-repo@beta'])
    await cli(cwd, fake, ['init', 'two', 'hcjmartin/alpha-repo@alpha'])
    await cli(cwd, fake, ['install', 'one'])
    await cli(cwd, fake, ['install', 'two'])

    // Non-interactive without --yes: the required first prompt refuses rather than hang (exit 2).
    const refused = await cli(cwd, fake, ['remove', 'one'])
    expect(refused.code).toBe(2)
    expect(refused.err).toContain('--yes')
    expect(existsSync(join(cwd, SETS_DIR, 'one'))).toBe(true)

    const spawnsBefore = fake.calls.length
    const removed = await cli(cwd, fake, ['remove', 'one', '--yes'])
    expect(removed.code).toBe(0)
    expect(existsSync(join(cwd, SETS_DIR, 'one'))).toBe(false)
    // A locally authored set has no recorded source, so the success line names its manifest path.
    expect(removed.out).toContain(
      'Skill-set "one" (from .agents/skills/skill-sets/one/one.skill-set.json) was successfully removed',
    )
    // alpha is shared with set "two" and survives; beta was exclusive and delegated upstream.
    expect(existsSync(join(cwd, SKILLS_DIR, 'alpha'))).toBe(true)
    expect(existsSync(join(cwd, SKILLS_DIR, 'beta'))).toBe(false)
    expect(removed.out).toContain('kept alpha: shared with another set')
    // --yes answered the second prompt too: only the unshared skill went to the upstream remove.
    const removeCall = fake.calls.slice(spawnsBefore).find((c) => c[3] === 'remove')
    expect(removeCall).toEqual(['npx', '-y', 'skills@1.11.0', 'remove', 'beta', '-p', '--yes'])
    const index = JSON.parse(readFileSync(join(cwd, SETS_DIR, INDEX_FILENAME), 'utf8')) as { sets: Record<string, unknown> }
    expect(Object.keys(index.sets)).toEqual(['two'])
  })

  it('scripted yes/yes cleans up unshared skills while the confirmed set is still present, then removes it', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    await cli(cwd, fake, ['add', url, '--yes'], { fetcher })
    const manifestPath = join(cwd, SETS_DIR, 'kit', 'kit.skill-set.json')
    let setPresentDuringCleanup = false
    const runner: CommandRunner = async (command, args, opts) => {
      if (args[2] === 'remove') setPresentDuringCleanup = existsSync(manifestPath)
      return fake.runner(command, args, opts)
    }
    const spawnsBefore = fake.calls.length
    const { code, out } = await cli(cwd, { ...fake, runner }, ['remove', 'kit'], { confirmAnswers: [true, true] })
    expect(code).toBe(0)
    expect(setPresentDuringCleanup).toBe(true)
    expect(existsSync(join(cwd, SETS_DIR, 'kit'))).toBe(false)
    expect(out).toContain(`Removal plan for "kit" (from ${url}):`)
    expect(out).toContain('optionally remove unshared skills: gamma')
    expect(out).toContain(`Skill-set "kit" (from ${url}) was successfully removed`)
    expect(existsSync(join(cwd, SKILLS_DIR, 'gamma'))).toBe(false)
    const removeCall = fake.calls.slice(spawnsBefore).find((c) => c[3] === 'remove')
    expect(removeCall).toEqual(['npx', '-y', 'skills@1.11.0', 'remove', 'gamma', '-p', '--yes'])
  })

  it('scripted yes/no removes the set but leaves its skills untouched', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    await cli(cwd, fake, ['add', url, '--yes'], { fetcher })
    const spawnsBefore = fake.calls.length
    const { code, out } = await cli(cwd, fake, ['remove', 'kit'], { confirmAnswers: [true, false] })
    expect(code).toBe(0)
    expect(existsSync(join(cwd, SETS_DIR, 'kit'))).toBe(false)
    expect(out).toContain(`Skill-set "kit" (from ${url}) was successfully removed`)
    expect(existsSync(join(cwd, SKILLS_DIR, 'gamma'))).toBe(true)
    expect(fake.calls.slice(spawnsBefore).some((c) => c[3] === 'remove')).toBe(false)
  })

  it('upstream cleanup failure preserves the set and reports that skill cleanup may be partial', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    await cli(cwd, fake, ['add', url, '--yes'], { fetcher })
    const manifestPath = join(cwd, SETS_DIR, 'kit', 'kit.skill-set.json')
    const runner: CommandRunner = async (command, args, opts) => {
      const result = await fake.runner(command, args, opts)
      return args[2] === 'remove'
        ? { ok: true, data: { exitCode: 7, stdout: '', stderr: 'cleanup failed' } }
        : result
    }

    const { code, err } = await cli(cwd, { ...fake, runner }, ['remove', 'kit'], { confirmAnswers: [true, true] })
    expect(code).toBe(1)
    expect(err).toContain('remains installed')
    expect(err).toContain('skill cleanup may have partially completed')
    expect(existsSync(manifestPath)).toBe(true)
    // The fake upstream did remove this folder before reporting failure, demonstrating why the
    // error cannot promise that skills were left untouched.
    expect(existsSync(join(cwd, SKILLS_DIR, 'gamma'))).toBe(false)
    const index = JSON.parse(readFileSync(join(cwd, SETS_DIR, INDEX_FILENAME), 'utf8')) as { sets: Record<string, unknown> }
    expect(Object.keys(index.sets)).toContain('kit')
  })

  it('declining the first prompt leaves the set and its skills in place', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    await cli(cwd, fake, ['init', 'one', 'hcjmartin/alpha-repo@alpha'])
    await cli(cwd, fake, ['install', 'one'])
    const spawnsBefore = fake.calls.length
    const { code, out } = await cli(cwd, fake, ['remove', 'one'], { confirmAnswers: [false] })
    expect(code).toBe(0)
    expect(out).toContain('Aborted — nothing removed.')
    expect(existsSync(join(cwd, SETS_DIR, 'one'))).toBe(true)
    expect(existsSync(join(cwd, SKILLS_DIR, 'alpha'))).toBe(true)
    expect(fake.calls.slice(spawnsBefore)).toHaveLength(0)
  })

  it('keeps a skill whose sibling member is unlocatable but names the same source', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    await cli(cwd, fake, ['init', 'one', 'hcjmartin/alpha-repo@alpha'])
    // Set "two" pins the same source to a ref that never installed, so locateMember fails
    // for it — the source-level fallback must still count the skill as shared.
    await cli(cwd, fake, ['init', 'two', 'hcjmartin/alpha-repo#v9'])
    await cli(cwd, fake, ['install', 'one'])
    const { code, out } = await cli(cwd, fake, ['remove', 'one', '--yes'])
    expect(code).toBe(0)
    expect(existsSync(join(cwd, SKILLS_DIR, 'alpha'))).toBe(true)
    expect(out).toContain('kept alpha: shared with another set (same source)')
  })
})

describe('add', () => {
  const manifestText = `${JSON.stringify(
    { name: 'fetched-set', version: '1.0.0', description: 'A shared set.', skills: ['hcjmartin/gamma-repo@gamma'] },
    null,
    2,
  )}\n`
  const fetcher = async (url: string) =>
    url === 'https://skill-set.md/fetched-set.skill-set.json'
      ? { ok: true as const, data: manifestText }
      : { ok: false as const, error: new Error('unexpected url') as never }

  it('fetches, summarises, requires confirmation, then installs', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)

    const refused = await cli(cwd, fake, ['add', 'https://skill-set.md/fetched-set.skill-set.json'], { fetcher })
    expect(refused.code).toBe(2)
    expect(refused.err).toContain('--yes')
    expect(existsSync(join(cwd, SETS_DIR, 'fetched-set'))).toBe(false)

    const added = await cli(cwd, fake, ['add', 'https://skill-set.md/fetched-set.skill-set.json', '--yes'], { fetcher })
    expect(added.code).toBe(0)
    expect(added.out).toContain('Set "fetched-set" v1.0.0 — "A shared set."')
    // Written verbatim: the fetched bytes are exactly what lands on disk.
    expect(readFileSync(join(cwd, SETS_DIR, 'fetched-set', 'fetched-set.skill-set.json'), 'utf8')).toBe(manifestText)
    expect(existsSync(join(cwd, SKILLS_DIR, 'gamma'))).toBe(true)

    const repeat = await cli(cwd, fake, ['add', 'https://skill-set.md/fetched-set.skill-set.json', '--yes'], { fetcher })
    expect(repeat.code).toBe(1)
    // The fetched summary still prints, so the user sees what the refused manifest contained.
    expect(repeat.out).toContain('Set "fetched-set" v1.0.0')
    expect(repeat.err).toContain('already exists')
    expect(repeat.err).toContain('skill-set remove fetched-set')
    expect(repeat.err).toContain('skill-set install fetched-set')
  })

  it('records the fetched URL as the set source, preserved across regeneration', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    const url = 'https://skill-set.md/fetched-set.skill-set.json'
    await cli(cwd, fake, ['add', url, '--yes'], { fetcher })
    // A locally authored set never gains a source.
    await cli(cwd, fake, ['init', 'local-set', 'hcjmartin/alpha-repo@alpha', '--yes'])

    const indexPath = join(cwd, SETS_DIR, INDEX_FILENAME)
    type Index = { sets: Record<string, { source?: string }> }
    const added = JSON.parse(readFileSync(indexPath, 'utf8')) as Index
    expect(added.sets['fetched-set']!.source).toBe(url)
    expect('source' in added.sets['local-set']!).toBe(false)

    // A later full regeneration over every set must carry the source forward untouched.
    await cli(cwd, fake, ['build'])
    const rebuilt = JSON.parse(readFileSync(indexPath, 'utf8')) as Index
    expect(rebuilt.sets['fetched-set']!.source).toBe(url)
    expect('source' in rebuilt.sets['local-set']!).toBe(false)
  })

  it('regenerates without sources when the existing index is unparseable', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    await cli(cwd, fake, ['init', 'here', 'hcjmartin/alpha-repo@alpha', '--yes'])
    const indexPath = join(cwd, SETS_DIR, INDEX_FILENAME)
    writeFileSync(indexPath, '{ not valid json')
    const { code } = await cli(cwd, fake, ['build'])
    expect(code).toBe(0)
    const index = JSON.parse(readFileSync(indexPath, 'utf8')) as { sets: Record<string, { source?: string }> }
    expect('source' in index.sets['here']!).toBe(false)
  })

  it('rejects plain http sources', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    const { code, err } = await cli(cwd, fake, ['add', 'http://example.test/set.skill-set.json'])
    expect(code).toBe(1)
    expect(err).toContain('HTTPS only')
  })
})

describe('add — trusted-host allowlist', () => {
  const body = (name: string) =>
    `${JSON.stringify({ name, version: '1.0.0', description: 'A set.', skills: ['hcjmartin/gamma-repo@gamma'] }, null, 2)}\n`
  const allowUrl = 'https://skill-set.md/allow-set.skill-set.json'
  const unknownUrl = 'https://unknown-origin.invalid/unknown-set.skill-set.json'

  // Records whether the fetcher was reached, so an aborted confirmation can be shown to fetch nothing.
  function tracked(map: Record<string, string>): { fetcher: RunOverrides['fetcher']; fetched: string[] } {
    const fetched: string[] = []
    const fetcher: RunOverrides['fetcher'] = async (url: string) => {
      fetched.push(url)
      return url in map
        ? { ok: true as const, data: map[url]! }
        : { ok: false as const, error: new Error('unexpected url') as never }
    }
    return { fetcher, fetched }
  }

  it('fetches from an allowlisted host without a host prompt', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    const { fetcher } = tracked({ [allowUrl]: body('allow-set') })
    // A single scripted answer covers the install confirm; if a host prompt had also fired it
    // would have consumed this answer, leaving the install confirm to refuse (exit 2).
    const { code } = await cli(cwd, fake, ['add', allowUrl], { fetcher, confirmAnswers: [true] })
    expect(code).toBe(0)
    expect(existsSync(join(cwd, SETS_DIR, 'allow-set'))).toBe(true)
  })

  it('confirms an unknown host before fetching, then installs on yes', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    const { fetcher, fetched } = tracked({ [unknownUrl]: body('unknown-set') })
    // First answer accepts the host, second accepts the install. The author-lock probe rides
    // on the already-accepted host, so it needs no third answer.
    const { code } = await cli(cwd, fake, ['add', unknownUrl], { fetcher, confirmAnswers: [true, true] })
    expect(code).toBe(0)
    expect(fetched).toEqual([unknownUrl, 'https://unknown-origin.invalid/unknown-set.skill-set.lock.json'])
    expect(existsSync(join(cwd, SETS_DIR, 'unknown-set'))).toBe(true)
  })

  it('aborts an unknown host on no, fetching nothing', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    const { fetcher, fetched } = tracked({ [unknownUrl]: body('unknown-set') })
    const { code, out } = await cli(cwd, fake, ['add', unknownUrl], { fetcher, confirmAnswers: [false] })
    expect(code).toBe(0)
    expect(out).toContain('Aborted — nothing fetched.')
    expect(fetched).toEqual([])
    expect(existsSync(join(cwd, SETS_DIR, 'unknown-set'))).toBe(false)
  })

  it('refuses an unknown host non-interactively without --yes (exit 2), fetching nothing', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    const { fetcher, fetched } = tracked({ [unknownUrl]: body('unknown-set') })
    const { code, err } = await cli(cwd, fake, ['add', unknownUrl], { fetcher })
    expect(code).toBe(2)
    expect(err).toContain('--yes')
    expect(fetched).toEqual([])
    expect(existsSync(join(cwd, SETS_DIR, 'unknown-set'))).toBe(false)
  })

  it('accepts an unknown host with --yes', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    const { fetcher, fetched } = tracked({ [unknownUrl]: body('unknown-set') })
    const { code } = await cli(cwd, fake, ['add', unknownUrl, '--yes'], { fetcher })
    expect(code).toBe(0)
    expect(fetched).toEqual([unknownUrl, 'https://unknown-origin.invalid/unknown-set.skill-set.lock.json'])
    expect(existsSync(join(cwd, SETS_DIR, 'unknown-set'))).toBe(true)
  })
})

describe('add — trusted sources store', () => {
  const body = (name: string) =>
    `${JSON.stringify({ name, version: '1.0.0', description: 'A set.', skills: ['hcjmartin/gamma-repo@gamma'] }, null, 2)}\n`
  const previous = process.env[CONFIG_DIR_ENV]
  afterEach(() => {
    if (previous === undefined) delete process.env[CONFIG_DIR_ENV]
    else process.env[CONFIG_DIR_ENV] = previous
  })

  function trusting(sources: Array<{ host: string; owner?: string }>): void {
    const dir = project()
    process.env[CONFIG_DIR_ENV] = dir
    const saved = saveTrustStore({ version: 1, sources: sources.map((s) => ({ ...s, addedAt: '2026-11-11T00:00:00.000Z' })) })
    expect(saved.ok).toBe(true)
  }

  function serving(url: string, name: string): { fetcher: RunOverrides['fetcher']; fetched: string[] } {
    const fetched: string[] = []
    const fetcher: RunOverrides['fetcher'] = async (requested: string) => {
      fetched.push(requested)
      return requested === url
        ? { ok: true as const, data: body(name) }
        : { ok: false as const, error: new Error('unexpected url') as never }
    }
    return { fetcher, fetched }
  }

  it('a trusted host needs no --yes for the host: one answer covers the install confirm', async () => {
    trusting([{ host: 'sets.example.test' }])
    const cwd = project()
    const url = 'https://sets.example.test/trusted-set.skill-set.json'
    const { fetcher, fetched } = serving(url, 'trusted-set')
    const { code } = await cli(cwd, fakeSkills(cwd), ['add', url], { fetcher, confirmAnswers: [true] })
    expect(code).toBe(0)
    expect(fetched[0]).toBe(url)
    expect(existsSync(join(cwd, SETS_DIR, 'trusted-set'))).toBe(true)
  })

  it('an owner entry trusts that GitHub owner only', async () => {
    trusting([{ host: 'raw.githubusercontent.com', owner: 'HCJMartin' }])
    const mine = 'https://raw.githubusercontent.com/hcjmartin/sets/main/owner-set.skill-set.json'
    const cwd = project()
    const ok = serving(mine, 'owner-set')
    expect((await cli(cwd, fakeSkills(cwd), ['add', mine], { fetcher: ok.fetcher, confirmAnswers: [true] })).code).toBe(0)

    const theirs = 'https://raw.githubusercontent.com/someone-else/sets/main/other-set.skill-set.json'
    const other = project()
    const refused = serving(theirs, 'other-set')
    const { code, err } = await cli(other, fakeSkills(other), ['add', theirs], { fetcher: refused.fetcher })
    expect(code).toBe(2)
    expect(err).toContain('skill-set trust raw.githubusercontent.com/someone-else')
    expect(refused.fetched).toEqual([])
  })

  it('dry run reports a store match as "trusted" with the matched scope', async () => {
    trusting([{ host: 'sets.example.test' }, { host: 'raw.githubusercontent.com', owner: 'hcjmartin' }])
    const cwd = project()
    const url = 'https://sets.example.test/trusted-set.skill-set.json'
    const host = await cli(cwd, fakeSkills(cwd), ['add', url, '--dry-run', '--json'], { fetcher: serving(url, 'trusted-set').fetcher })
    expect((JSON.parse(host.out) as { data: { trust: unknown } }).data.trust).toEqual({
      state: 'trusted',
      host: 'sets.example.test',
      scope: 'sets.example.test',
    })

    const gh = 'https://raw.githubusercontent.com/HCJMartin/sets/main/owner-set.skill-set.json'
    const owner = await cli(cwd, fakeSkills(cwd), ['add', gh, '--dry-run', '--json'], { fetcher: serving(gh, 'owner-set').fetcher })
    expect((JSON.parse(owner.out) as { data: { trust: unknown } }).data.trust).toEqual({
      state: 'trusted',
      host: 'raw.githubusercontent.com',
      owner: 'HCJMartin',
      scope: 'raw.githubusercontent.com/hcjmartin',
    })
    expect(existsSync(join(cwd, SETS_DIR))).toBe(false)
  })

  it('a malformed store stops add from an unrecognised host before any fetch', async () => {
    const dir = project()
    process.env[CONFIG_DIR_ENV] = dir
    writeFileSync(join(dir, TRUST_STORE_FILENAME), '{"version":1,"sources":"nope"}')
    const cwd = project()
    const url = 'https://sets.example.test/trusted-set.skill-set.json'
    const { fetcher, fetched } = serving(url, 'trusted-set')
    const { code, out } = await cli(cwd, fakeSkills(cwd), ['add', url, '--yes', '--json'], { fetcher })
    expect(code).toBe(1)
    expect((JSON.parse(out) as { error: { code: string } }).error.code).toBe('ERR_SKILLSET_INVALID_TRUST_STORE')
    expect(fetched).toEqual([])
  })

  it('a malformed store warns once and is ignored for a built-in provider', async () => {
    const dir = project()
    process.env[CONFIG_DIR_ENV] = dir
    const storePath = join(dir, TRUST_STORE_FILENAME)
    writeFileSync(storePath, '{ nope')
    const cwd = project()
    const url = `${DEFAULT_DIRECTORY}/trusted-set/trusted-set.skill-set.json`
    const { fetcher, fetched } = serving(url, 'trusted-set')
    const { code, out, err } = await cli(cwd, fakeSkills(cwd), ['add', url, '--dry-run', '--json'], { fetcher })
    expect(code).toBe(0)
    expect(fetched).toEqual([url])
    expect((JSON.parse(out) as { data: { trust: unknown } }).data.trust).toEqual({ state: 'allowlisted', host: 'skill-sets.md' })
    expect(err).toContain(`warning: ignoring the trusted sources file at ${storePath}`)
    expect(err).toContain('Delete it to clear this warning.')
    expect(err.match(/warning: ignoring/g)).toHaveLength(1)
    expect(readFileSync(storePath, 'utf8')).toBe('{ nope')
  })
})

describe('add — shorthand sources', () => {
  const body = (name: string) =>
    `${JSON.stringify({ name, version: '1.0.0', description: 'A set.', skills: ['hcjmartin/gamma-repo@gamma'] }, null, 2)}\n`
  const kitUrl = `${DEFAULT_DIRECTORY}/kit/kit.skill-set.json`

  function tracked(map: Record<string, string>): { fetcher: RunOverrides['fetcher']; fetched: string[] } {
    const fetched: string[] = []
    const fetcher: RunOverrides['fetcher'] = async (url: string) => {
      fetched.push(url)
      return url in map
        ? { ok: true as const, data: map[url]! }
        : { ok: false as const, error: new Error('unexpected url') as never }
    }
    return { fetcher, fetched }
  }

  it('a bare name resolves to the default directory and records the expanded source', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    const { fetcher, fetched } = tracked({ [kitUrl]: body('kit') })
    const { code, out } = await cli(cwd, fake, ['add', 'kit', '--yes'], { fetcher })
    expect(code).toBe(0)
    expect(out).toContain(`Adding skill-set from ${kitUrl}...`)
    expect(fetched[0]).toBe(kitUrl)
    const index = JSON.parse(readFileSync(join(cwd, SETS_DIR, INDEX_FILENAME), 'utf8')) as {
      sets: Record<string, { source?: string }>
    }
    expect(index.sets['kit']!.source).toBe(kitUrl)
  })

  it('a bare name carries a #sha256= fragment through to the pin', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    const { fetcher, fetched } = tracked({ [kitUrl]: body('kit') })
    // A wrong pin proves the fragment reached verification; the fetch stays fragment-free.
    const { code, err } = await cli(cwd, fake, ['add', `kit#sha256=${'b'.repeat(64)}`, '--yes'], { fetcher })
    expect(code).toBe(3)
    expect(err).toContain('did not match the verification hash')
    expect(fetched[0]).toBe(kitUrl)
  })

  it.each([
    [`${DEFAULT_DIRECTORY}/kit`],
    [`${DEFAULT_DIRECTORY}/kit/`],
  ])('a directory URL %s expands to the manifest inside it', async (short) => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    const { fetcher, fetched } = tracked({ [kitUrl]: body('kit') })
    const { code } = await cli(cwd, fake, ['add', short, '--yes'], { fetcher })
    expect(code).toBe(0)
    expect(fetched[0]).toBe(kitUrl)
  })

  it('an unknown-host directory URL expands but still prompts for the host', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    const full = 'https://unknown-origin.invalid/sets/kit/kit.skill-set.json'
    const { fetcher, fetched } = tracked({ [full]: body('kit') })
    const { code } = await cli(cwd, fake, ['add', 'https://unknown-origin.invalid/sets/kit'], {
      fetcher,
      confirmAnswers: [true, true],
    })
    expect(code).toBe(0)
    expect(fetched[0]).toBe(full)
  })

  it('expandAddSource leaves non-shorthand sources untouched', () => {
    const never = () => false
    // Already a manifest URL, with and without a fragment.
    expect(expandAddSource(`${kitUrl}#sha256=${'a'.repeat(64)}`, never)).toBe(`${kitUrl}#sha256=${'a'.repeat(64)}`)
    expect(expandAddSource(kitUrl, never)).toBe(kitUrl)
    // Last segment is not a bare set name (dots, uppercase, or nothing at all).
    expect(expandAddSource('https://skill-sets.md/sets/kit.skill-set.lock.json', never)).toBe('https://skill-sets.md/sets/kit.skill-set.lock.json')
    expect(expandAddSource('https://skill-sets.md/sets/Kit', never)).toBe('https://skill-sets.md/sets/Kit')
    expect(expandAddSource('https://skill-sets.md', never)).toBe('https://skill-sets.md')
    // Paths and http URLs pass through for the existing flows to accept or reject.
    expect(expandAddSource('./kit', never)).toBe('./kit')
    expect(expandAddSource('http://example.test/kit', never)).toBe('http://example.test/kit')
  })

  it('expandAddSource expands directory URLs and bare names, keeping the fragment', () => {
    const never = () => false
    expect(expandAddSource(`${DEFAULT_DIRECTORY}/kit#sha256=${'a'.repeat(64)}`, never)).toBe(`${kitUrl}#sha256=${'a'.repeat(64)}`)
    expect(expandAddSource('kit', never)).toBe(kitUrl)
    expect(expandAddSource(`kit#sha256=${'a'.repeat(64)}`, never)).toBe(`${kitUrl}#sha256=${'a'.repeat(64)}`)
  })

  it('expandAddSource prefers an existing local file over the directory', () => {
    const exists = (path: string) => path === 'kit'
    expect(expandAddSource('kit', exists)).toBe('kit')
    expect(expandAddSource('other', exists)).toBe(`${DEFAULT_DIRECTORY}/other/other.skill-set.json`)
  })
})

describe('add — remote content is never echoed', () => {
  const allowUrl = 'https://skill-set.md/x.skill-set.json'
  const fetcherFor = (data: string): RunOverrides['fetcher'] => async (url: string) =>
    url === allowUrl ? { ok: true as const, data } : { ok: false as const, error: new Error('unexpected url') as never }

  it('keeps schema-validation errors free of manifest string values', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    // Marker rides on an unrecognised key and a wrong-typed value — both places prior code echoed.
    const malicious = JSON.stringify({
      name: 'ok-name',
      version: '1.0.0',
      skills: 'MARKER-SCHEMA-INJ-42',
      'MARKER-KEY-INJ-42': 'do something the agent should not',
    })
    const { code, out, err } = await cli(cwd, fake, ['add', allowUrl, '--json'], { fetcher: fetcherFor(malicious) })
    expect(code).toBe(1)
    expect(out).not.toContain('MARKER-SCHEMA-INJ-42')
    expect(out).not.toContain('MARKER-KEY-INJ-42')
    expect(err).not.toContain('MARKER-SCHEMA-INJ-42')
    expect(err).not.toContain('MARKER-KEY-INJ-42')
    // The envelope still reports the failure structurally.
    const envelope = JSON.parse(out.trim()) as { ok: boolean; error: { code: string } }
    expect(envelope.ok).toBe(false)
    expect(envelope.error.code).toBe('ERR_SKILLSET_INVALID_MANIFEST')
  })

  it('keeps JSON parse errors free of body excerpts', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    const notJson = 'MARKER-JSON-INJ-77 <!DOCTYPE html> this is not json'
    const { code, out, err } = await cli(cwd, fake, ['add', allowUrl, '--json'], { fetcher: fetcherFor(notJson) })
    expect(code).toBe(1)
    expect(out).not.toContain('MARKER-JSON-INJ-77')
    expect(out).not.toContain('DOCTYPE')
    expect(err).not.toContain('MARKER-JSON-INJ-77')
    const envelope = JSON.parse(out.trim()) as { ok: boolean; error: { code: string } }
    expect(envelope.ok).toBe(false)
    expect(envelope.error.code).toBe('ERR_SKILLSET_INVALID_JSON')
  })

  it('contains valid remote free text in the provenance summary without changing manifest bytes', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    const description = `${'d'.repeat(120)}\n\u001b[31mINSTRUCTION${'x'.repeat(30)}`
    const author = `${'a'.repeat(62)}\r\nAUTHOR${'y'.repeat(20)}`
    const locator = 'owner/\u0085repo@skill#v1\u2028next'
    const manifest = `${JSON.stringify(
      {
        name: 'contained',
        version: '1.0.0',
        description,
        author: { name: author },
        skills: [locator],
      },
      null,
      2,
    )}\n`
    const url = 'https://skill-set.md/contained.skill-set.json'
    const fetcher: RunOverrides['fetcher'] = async (requested) =>
      requested === url
        ? { ok: true as const, data: manifest }
        : { ok: false as const, error: new Error('no sidecar') as never }

    const { code, out } = await cli(cwd, fake, ['add', url, '--yes'], { fetcher })

    expect(code).toBe(0)
    const summary = out.split('\n').filter((line) => line.startsWith('Set ') || line.startsWith('author:') || line.startsWith('  "'))
    expect(summary).toHaveLength(3)
    expect(
      summary.every((line) =>
        [...line].every((character) => {
          const codePoint = character.codePointAt(0)!
          return !(
            codePoint <= 0x1f ||
            (codePoint >= 0x7f && codePoint <= 0x9f) ||
            codePoint === 0x2028 ||
            codePoint === 0x2029
          )
        }),
      ),
    ).toBe(true)
    expect(summary[0]).toBe(`Set "contained" v1.0.0 — "${'d'.repeat(120)}[31mINS…"`)
    expect([...(JSON.parse(summary[0]!.split(' — ')[1]!) as string)]).toHaveLength(128)
    expect(summary[1]).toBe(`author: "${'a'.repeat(62)}A…"`)
    expect([...(JSON.parse(summary[1]!.slice('author: '.length)) as string)]).toHaveLength(64)
    expect(summary[2]).toContain('"owner/repo@skill#v1next"')
    expect(summary[2]).toContain('(source "owner/repo", pinned "v1next")')
    expect(readFileSync(join(cwd, SETS_DIR, 'contained', 'contained.skill-set.json'), 'utf8')).toBe(manifest)
  })
})

describe('multi-skill members are rejected before install', () => {
  function rejectsAsMulti(fake: FakeSkills, calls: string[][]): CommandRunner {
    return async (command, args, opts) => {
      calls.push([command, ...args])
      if (args.includes('--list')) {
        expect(opts?.capture).toBe(true)
        const stdout = [
          '\u001b[?25h◇  Found \u001b[32m4\u001b[0m skills',
          '│', '◇  Available Skills', 'Example Group',
          '│', '│    \u001b[36mone\u001b[0m', '│', '│      description',
          '│', '│    two', 'General', '│', '│    three', '│', '│    four',
          '└  Use --skill <name> to install specific skills',
        ].join('\n')
        return { ok: true, data: { exitCode: 0, stdout, stderr: '' } }
      }
      return fake.runner(command, args, opts)
    }
  }

  it.each([['install', 'running'], ['share', 'staging']])('%s prints only its probe and writes no skill folder or upstream lock entry', async (command, label) => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    await cli(cwd, fake, ['init', 'multi', 'owner/multi-repo'])
    const calls: string[][] = []

    const { code, out, err } = await cli(cwd, { ...fake, runner: rejectsAsMulti(fake, calls) }, [command, 'multi', '--yes'])

    expect(code).toBe(1)
    expect(err).toContain('matches 4 available skills (one, two, and 2 more)')
    expect(err).toContain('Name one skill explicitly, e.g. "owner/multi-repo@one". Run "npx skills add owner/multi-repo --list" to see the available names.')
    expect(err).toContain('Nothing was installed')
    expect(calls).toEqual([['npx', '-y', 'skills@1.11.0', 'add', 'owner/multi-repo', '--list']])
    expect(out.split('\n').filter((line) => line.startsWith(`${label}:`))).toEqual([`${label}: ${calls[0]!.join(' ')}`])
    expect(existsSync(join(cwd, 'skills-lock.json'))).toBe(false)
    expect(existsSync(join(cwd, SKILLS_DIR, 'one'))).toBe(false)
    expect(existsSync(join(cwd, SKILLS_DIR, 'two'))).toBe(false)
  })

  it('keeps all candidates on the failed member in JSON and preserves the ref in the fix', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    await cli(cwd, fake, ['init', 'multi', 'owner/multi-repo#v1'])
    const { out } = await cli(cwd, { ...fake, runner: rejectsAsMulti(fake, []) }, ['install', 'multi', '--json'])
    expect(JSON.parse(out)).toMatchObject({
      ok: false, command: 'install', error: {
        code: 'ERR_SKILLSET_INSTALL_FAILED',
        hint: 'Name one skill explicitly, e.g. "owner/multi-repo@one#v1". Run "npx skills add owner/multi-repo#v1 --list" to see the available names.',
        data: { failed: [{
          locator: 'owner/multi-repo#v1', code: 'ERR_SKILLSET_RESOLVE_AMBIGUOUS',
          data: { source: 'owner/multi-repo', count: 4, candidates: ['one', 'two', 'three', 'four'] },
        }] },
      },
    })
  })

  it('add reaches only the no-write probe and creates no skill folder or upstream lock entry', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    const calls: string[][] = []
    const url = 'https://skill-set.md/multi.skill-set.json'
    const manifest = `${JSON.stringify({ name: 'multi', version: '1.0.0', skills: ['owner/multi-repo'] }, null, 2)}\n`
    const fetcher: RunOverrides['fetcher'] = async (requested) =>
      requested === url
        ? { ok: true as const, data: manifest }
        : { ok: false as const, error: new Error('no sidecar') as never }

    const { code, out, err } = await cli(cwd, { ...fake, runner: rejectsAsMulti(fake, calls) }, ['add', url, '--yes'], {
      fetcher,
    })

    expect(code).toBe(1)
    expect(err).toContain('matches 4 available skills (one, two, and 2 more)')
    expect(calls).toEqual([['npx', '-y', 'skills@1.11.0', 'add', 'owner/multi-repo', '--list']])
    expect(out.split('\n').filter((line) => line.startsWith('running:'))).toEqual([`running: ${calls[0]!.join(' ')}`])
    expect(existsSync(join(cwd, 'skills-lock.json'))).toBe(false)
    expect(existsSync(join(cwd, SKILLS_DIR, 'one'))).toBe(false)
    expect(existsSync(join(cwd, SKILLS_DIR, 'two'))).toBe(false)
  })

  it('add reports the probe and its fix when rechecking published content in staging', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    const locator = 'owner/multi-repo'
    await cli(cwd, fake, ['init', 'base', locator, '--yes'])
    const calls: string[][] = []
    const probe = rejectsAsMulti(fake, calls)
    const runner: CommandRunner = (command, args, opts) =>
      opts?.cwd === cwd ? fake.runner(command, args, opts) : probe(command, args, opts)
    const manifest = join(cwd, 'multi.skill-set.json')
    writeFileSync(manifest, JSON.stringify({ name: 'multi', version: '1.0.0', skills: [locator] }))
    const { code, out, err } = await cli(cwd, { ...fake, runner }, ['add', manifest, '--hash', `sha256:${'a'.repeat(64)}`, '--yes'])
    expect(code).toBe(3)
    expect(calls).toEqual([['npx', '-y', 'skills@1.11.0', 'add', locator, '--list']])
    expect(out.split('\n').filter((line) => line.startsWith('verifying published content:'))).toEqual([
      `verifying published content: ${calls[0]!.join(' ')}`,
    ])
    expect(err).toContain('matches 4 available skills (one, two, and 2 more)')
    expect(err).toContain('Name one skill explicitly, e.g. "owner/multi-repo@one". Run "npx skills add owner/multi-repo --list"')
  })
})

// Mirrors the fake's SKILL.md body, so author locks can be written before anything installs.
function installedSkillHash(skill: string): string {
  const body = `---\nname: ${skill}\ndescription: "Does ${skill} things. Use when ${skill} work comes up."\n---\n\nBody of ${skill}.\n`
  return createHash('sha256')
    .update('SKILL.md', 'utf8')
    .update(Buffer.from([0]))
    .update(body, 'utf8')
    .update(Buffer.from([0]))
    .digest('hex')
}

describe('share', () => {
  it('exports only a manifest and lock, hashing staged remote content instead of mutated local folders', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    await cli(cwd, fake, ['init', 'portable', 'hcjmartin/alpha-repo@alpha', '--yes'])
    appendFileSync(join(cwd, SKILLS_DIR, 'alpha', 'SKILL.md'), '\nlocal mutation that should not enter the share lock\n')

    const { code, out } = await cli(cwd, fake, ['share', 'portable', '--yes'])
    expect(code).toBe(0)
    expect(out).toContain('Created shareable skill-set at .agents/skills/skill-sets/_share/portable')
    expect(out).toContain('The lock was generated from the live skills, not your local files.')
    expect(out).toContain('share a validating install command: npx @skill-set/cli add https://<skill-set-url>#sha256=')
    expect(out).toContain('Notice: 1 installed local skill differs from the fetched remote content used for this share lock')
    expect(out).toContain('hcjmartin/alpha-repo@alpha (skill alpha)')

    const shareDir = join(cwd, SETS_DIR, '_share', 'portable')
    expect(existsSync(join(shareDir, 'portable.skill-set.json'))).toBe(true)
    expect(existsSync(join(shareDir, 'portable.skill-set.lock.json'))).toBe(true)
    expect(existsSync(join(shareDir, 'SKILL-SET.md'))).toBe(false)
    expect(existsSync(join(cwd, SETS_DIR, 'portable', 'portable.skill-set.lock.json'))).toBe(false)

    const lock = parseSetLock(readFileSync(join(shareDir, 'portable.skill-set.lock.json'), 'utf8'))
    expect(lock.ok).toBe(true)
    if (lock.ok) {
      expect(lock.data.skills['hcjmartin/alpha-repo@alpha']!.computedHash).toBe(installedSkillHash('alpha'))
    }
    expect(readFileSync(join(cwd, SKILLS_DIR, 'alpha', 'SKILL.md'), 'utf8')).toContain('local mutation')
  })

  it('--json surfaces the local-vs-remote drift the human notice reports', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    await cli(cwd, fake, ['init', 'portable', 'hcjmartin/alpha-repo@alpha', '--yes'])
    appendFileSync(join(cwd, SKILLS_DIR, 'alpha', 'SKILL.md'), '\nlocal mutation that should not enter the share lock\n')

    const { code, out } = await cli(cwd, fake, ['share', 'portable', '--yes', '--json'])
    expect(code).toBe(0)
    const envelope = JSON.parse(out) as {
      data: { localMismatches?: Array<{ locator: string; skill: string }> }
    }
    expect(envelope.data.localMismatches).toEqual([{ locator: 'hcjmartin/alpha-repo@alpha', skill: 'alpha' }])
  })

  it('accepts a hand-written manifest path, output path, and optional metadata prompts', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    mkdirSync(join(cwd, 'custom'), { recursive: true })
    writeFileSync(
      join(cwd, 'custom', 'custom.skill-set.json'),
      `${JSON.stringify({ name: 'custom', version: '1.2.3', skills: ['hcjmartin/beta-repo@beta'] }, null, 2)}\n`,
    )

    const { code } = await cli(
      cwd,
      fake,
      ['share', '--manifest', 'custom/custom.skill-set.json', '--output', 'exports/custom'],
      { promptAnswers: ['Custom share description.', 'Harry Martin', 'https://example.com/harry', 'https://example.com/custom'] },
    )
    expect(code).toBe(0)

    const manifest = JSON.parse(readFileSync(join(cwd, 'exports', 'custom', 'custom.skill-set.json'), 'utf8')) as {
      description?: string
      author?: { name?: string; url?: string }
      homepage?: string
    }
    expect(manifest.description).toBe('Custom share description.')
    expect(manifest.author).toEqual({ name: 'Harry Martin', url: 'https://example.com/harry' })
    expect(manifest.homepage).toBe('https://example.com/custom')
    expect(existsSync(join(cwd, 'exports', 'custom', 'custom.skill-set.lock.json'))).toBe(true)
  })

  it('can prompt for the input when no set name or manifest path is provided', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    await cli(cwd, fake, ['init', 'prompted', 'hcjmartin/gamma-repo@gamma'])

    const { code, out } = await cli(cwd, fake, ['share'], { promptAnswers: ['prompted'], confirmAnswers: [true] })
    expect(code).toBe(0)
    expect(out).toContain('Created shareable skill-set at .agents/skills/skill-sets/_share/prompted')
  })

  it('keeps the export namespace separate from a real set named share', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    await cli(cwd, fake, ['init', 'share', 'hcjmartin/delta-repo@delta'])

    const { code } = await cli(cwd, fake, ['share', 'share', '--yes'])
    expect(code).toBe(0)
    expect(existsSync(join(cwd, SETS_DIR, 'share', 'share.skill-set.json'))).toBe(true)
    expect(existsSync(join(cwd, SETS_DIR, '_share', 'share', 'share.skill-set.json'))).toBe(true)
  })

  it('lets an interactive user keep staged content for review', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    await cli(cwd, fake, ['init', 'reviewable', 'hcjmartin/epsilon-repo@epsilon'])

    const { code, out } = await cli(cwd, fake, ['share', 'reviewable', '--output', 'exports/reviewable'], {
      interactive: true,
      promptAnswers: ['', '', ''],
      confirmAnswers: [false],
    })
    expect(code).toBe(0)
    expect(out).toContain('Staged skill contents used for this share lock are at:')
    const kept = /Staged files kept at (.+)/.exec(out)?.[1]
    expect(kept).toBeDefined()
    expect(existsSync(kept!)).toBe(true)
    rmSync(kept!, { recursive: true, force: true })
  })

  it('rejects local-only members before staging anything', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    mkdirSync(join(cwd, SETS_DIR, 'local'), { recursive: true })
    writeFileSync(
      join(cwd, SETS_DIR, 'local', 'local.skill-set.json'),
      `${JSON.stringify({ name: 'local', version: '0.1.0', skills: ['./skills/draft-skill'] }, null, 2)}\n`,
    )

    const { code, err } = await cli(cwd, fake, ['share', 'local', '--output', 'share/local'])
    expect(code).toBe(1)
    expect(err).toContain('Cannot share "local"')
    expect(err).toContain('source is local to this machine')
    expect(fake.calls).toHaveLength(0)
    expect(existsSync(join(cwd, 'share', 'local'))).toBe(false)
  })
})

describe('add — shared-set verification', () => {
  const manifestUrl = 'https://skill-set.md/kit.skill-set.json'
  const sidecarUrl = 'https://skill-set.md/kit.skill-set.lock.json'
  const kitManifest = `${JSON.stringify(
    { name: 'kit', version: '1.0.0', description: 'A kit.', skills: ['hcjmartin/gamma-repo@gamma'] },
    null,
    2,
  )}\n`
  const gammaHash = installedSkillHash('gamma')
  const kitSetHash = setHash({ 'hcjmartin/gamma-repo@gamma': gammaHash })
  const authorLock = serializeSetLock(
    createSetLock('kit', '1.0.0', { 'hcjmartin/gamma-repo@gamma': { skill: 'gamma', computedHash: gammaHash } }),
  )
  const wrongLock = serializeSetLock(
    createSetLock('kit', '1.0.0', { 'hcjmartin/gamma-repo@gamma': { skill: 'gamma', computedHash: 'a'.repeat(64) } }),
  )
  const mapFetcher = (map: Record<string, string>): RunOverrides['fetcher'] => async (url: string) =>
    url in map ? { ok: true as const, data: map[url]! } : { ok: false as const, error: new Error('unexpected url') as never }

  it('adopts a matching author lock verbatim and reports the verification', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    const { code, out } = await cli(cwd, fake, ['add', manifestUrl, '--yes'], {
      fetcher: mapFetcher({ [manifestUrl]: kitManifest, [sidecarUrl]: authorLock }),
    })
    expect(code).toBe(0)
    expect(out).toContain('author lock found — remote content will be verified against it')
    expect(out).toContain('Verified 1/1 member skills against the author lock')
    expect(fake.calls).toHaveLength(1)
    // Adopted byte-for-byte, like the manifest: the bytes that verified are what land.
    expect(readFileSync(join(cwd, SETS_DIR, 'kit', 'kit.skill-set.lock.json'), 'utf8')).toBe(authorLock)
    expect(readFileSync(join(cwd, SETS_DIR, 'kit', 'SKILL-SET.md'), 'utf8')).toContain('Locked at set version 1.0.0.')
  })

  it('verifies pre-existing drifted skills from staged remote content, leaving local edits untouched', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    await cli(cwd, fake, ['init', 'base', 'hcjmartin/gamma-repo@gamma', '--yes'])
    appendFileSync(join(cwd, SKILLS_DIR, 'gamma', 'SKILL.md'), '\nlocal drift before adding a shared set\n')

    const pairUrl = 'https://skill-set.md/pair.skill-set.json'
    const pairManifest = `${JSON.stringify(
      { name: 'pair', version: '1.0.0', skills: ['hcjmartin/gamma-repo@gamma', 'hcjmartin/delta-repo@delta'] },
      null,
      2,
    )}\n`
    const pairLock = serializeSetLock(
      createSetLock('pair', '1.0.0', {
        'hcjmartin/gamma-repo@gamma': { skill: 'gamma', computedHash: gammaHash },
        'hcjmartin/delta-repo@delta': { skill: 'delta', computedHash: installedSkillHash('delta') },
      }),
    )
    const runner: CommandRunner = async (command, args, opts) => {
      const runCwd = opts?.cwd ?? cwd
      if (runCwd === cwd && args[2] === 'add') {
        const skillFlag = args.indexOf('--skill')
        const skill = skillFlag === -1 ? args[3]!.split('/').pop()! : args[skillFlag + 1]!
        if (existsSync(join(cwd, SKILLS_DIR, skill))) {
          return { ok: true, data: { exitCode: 0, stdout: JSON.stringify([{ name: skill, status: 'installed', security: null }]), stderr: '' } }
        }
      }
      return fake.runner(command, args, opts)
    }

    const { code, out } = await cli(cwd, { ...fake, runner }, ['add', pairUrl, '--yes'], {
      fetcher: mapFetcher({ [pairUrl]: pairManifest, 'https://skill-set.md/pair.skill-set.lock.json': pairLock }),
    })
    expect(code).toBe(0)
    expect(out).toContain('Verified 2/2 member skills against the author lock')
    expect(out).toContain('1 member skill already installed; fetching published content to verify this set without changing your installed copies.')
    expect(out).toContain('Notice: 1 installed local skill differs from the verified remote content for this set')
    expect(out).toContain('hcjmartin/gamma-repo@gamma (skill gamma)')
    expect(readFileSync(join(cwd, SKILLS_DIR, 'gamma', 'SKILL.md'), 'utf8')).toContain('local drift')
    expect(existsSync(join(cwd, SKILLS_DIR, 'delta'))).toBe(true)
    expect(readFileSync(join(cwd, SETS_DIR, 'pair', 'pair.skill-set.lock.json'), 'utf8')).toBe(pairLock)
  })

  it('with no author lock published, --hash verifies the rollup and writes the computed lock', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    const { code, out } = await cli(cwd, fake, ['add', manifestUrl, '--hash', `sha256:${kitSetHash}`, '--yes'], {
      fetcher: mapFetcher({ [manifestUrl]: kitManifest }),
    })
    expect(code).toBe(0)
    expect(out).toContain('no author lock published for this set')
    expect(out).toContain('Verified: set hash matches the pinned sha256')
    const lock = parseSetLock(readFileSync(join(cwd, SETS_DIR, 'kit', 'kit.skill-set.lock.json'), 'utf8'))
    expect(lock.ok).toBe(true)
    if (lock.ok) expect(lock.data.setHash).toBe(kitSetHash)
  })

  it('--json reports verified: "both" when the author lock and the pinned hash agree', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    const { code, out } = await cli(cwd, fake, ['add', manifestUrl, '--hash', `sha256:${kitSetHash}`, '--yes', '--json'], {
      fetcher: mapFetcher({ [manifestUrl]: kitManifest, [sidecarUrl]: authorLock }),
    })
    expect(code).toBe(0)
    const envelope = JSON.parse(out.trim()) as {
      ok: boolean
      data: {
        verified: string
        added: boolean
        detail: { verification: { stagedFallback: boolean; stagedMembers: string[]; localMismatches: unknown[] } }
      }
    }
    expect(envelope.ok).toBe(true)
    expect(envelope.data.added).toBe(true)
    expect(envelope.data.verified).toBe('both')
    expect(envelope.data.detail.verification).toEqual({ stagedFallback: false, stagedMembers: [], localMismatches: [] })
  })

  it('--json groups fallback verification details under detail', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    await cli(cwd, fake, ['init', 'base', 'hcjmartin/gamma-repo@gamma', '--yes'])
    appendFileSync(join(cwd, SKILLS_DIR, 'gamma', 'SKILL.md'), '\nlocal drift before adding a shared set\n')
    const runner: CommandRunner = async (command, args, opts) => {
      const runCwd = opts?.cwd ?? cwd
      if (runCwd === cwd && args[2] === 'add') {
        const skillFlag = args.indexOf('--skill')
        const skill = skillFlag === -1 ? args[3]!.split('/').pop()! : args[skillFlag + 1]!
        if (existsSync(join(cwd, SKILLS_DIR, skill))) {
          return { ok: true, data: { exitCode: 0, stdout: JSON.stringify([{ name: skill, status: 'installed', security: null }]), stderr: '' } }
        }
      }
      return fake.runner(command, args, opts)
    }

    const { code, out } = await cli(cwd, { ...fake, runner }, ['add', manifestUrl, '--yes', '--json'], {
      fetcher: mapFetcher({ [manifestUrl]: kitManifest, [sidecarUrl]: authorLock }),
    })
    expect(code).toBe(0)
    const envelope = JSON.parse(out.trim()) as {
      ok: boolean
      data: { detail: { verification: { stagedFallback: boolean; stagedMembers: string[]; localMismatches: Array<{ locator: string; skill: string }> } } }
    }
    expect(envelope.ok).toBe(true)
    expect(envelope.data.detail.verification.stagedFallback).toBe(true)
    expect(envelope.data.detail.verification.stagedMembers).toEqual(['hcjmartin/gamma-repo@gamma'])
    expect(envelope.data.detail.verification.localMismatches).toEqual([{ locator: 'hcjmartin/gamma-repo@gamma', skill: 'gamma' }])
  })

  it('a mismatched member is named with both hashes, and nothing is kept', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    const { code, err } = await cli(cwd, fake, ['add', manifestUrl, '--yes'], {
      fetcher: mapFetcher({ [manifestUrl]: kitManifest, [sidecarUrl]: wrongLock }),
    })
    expect(code).toBe(3)
    expect(err).toContain('The skill set did not match the published lock.')
    expect(err).toContain(`hcjmartin/gamma-repo@gamma (skill gamma): expected ${'a'.repeat(64)}, computed ${gammaHash}`)
    expect(err).toContain('Nothing was kept: the set files were removed.')
    // Rollback: the installed skill, its upstream lock entry, and the set's own files are gone.
    expect(existsSync(join(cwd, SKILLS_DIR, 'gamma'))).toBe(false)
    expect(existsSync(join(cwd, SETS_DIR, 'kit'))).toBe(false)
    const upstream = JSON.parse(readFileSync(join(cwd, 'skills-lock.json'), 'utf8')) as { skills: Record<string, unknown> }
    expect('gamma' in upstream.skills).toBe(false)
  })

  it('rollback removes the lock entry by the skill name when it differs from the folder name', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    const manifestPath = join(cwd, 'odd.skill-set.json')
    writeFileSync(manifestPath, JSON.stringify({ name: 'odd', version: '1.0.0', skills: ['hcjmartin/odd-repo'] }, null, 2))
    const runner: CommandRunner = async (command, args, opts) => {
      const runCwd = opts?.cwd ?? cwd
      if (runCwd === cwd && args[2] === 'add' && !args.includes('--list') && args[3]?.endsWith('/odd-repo')) {
        const folder = join(cwd, SKILLS_DIR, 'my-odd-skill')
        mkdirSync(folder, { recursive: true })
        writeFileSync(join(folder, 'SKILL.md'), '---\nname: My Odd Skill\ndescription: "Does odd things. Use when odd work comes up."\n---\n\nBody.\n')
        const lockPath = join(cwd, 'skills-lock.json')
        const lock = existsSync(lockPath)
          ? (JSON.parse(readFileSync(lockPath, 'utf8')) as { version: number; skills: Record<string, unknown> })
          : { version: 1, skills: {} }
        lock.skills['My Odd Skill'] = { source: 'hcjmartin/odd-repo', sourceType: 'github', computedHash: 'f'.repeat(64) }
        writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`)
        return {
          ok: true,
          data: { exitCode: 0, stdout: JSON.stringify([{ name: 'My Odd Skill', status: 'installed', security: null }]), stderr: '' },
        }
      }
      return fake.runner(command, args, opts)
    }

    const { code, err } = await cli(cwd, { ...fake, runner }, ['add', manifestPath, '--hash', `sha256:${'a'.repeat(64)}`, '--yes'])
    expect(code).toBe(3)
    expect(err).toContain('Nothing was kept')
    expect(existsSync(join(cwd, SKILLS_DIR, 'my-odd-skill'))).toBe(false)
    const upstream = JSON.parse(readFileSync(join(cwd, 'skills-lock.json'), 'utf8')) as { skills: Record<string, unknown> }
    expect('My Odd Skill' in upstream.skills).toBe(false)
  })

  it('--json reports the verification mismatch structurally with its own error code', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    const { code, out } = await cli(cwd, fake, ['add', manifestUrl, '--yes', '--json'], {
      fetcher: mapFetcher({ [manifestUrl]: kitManifest, [sidecarUrl]: wrongLock }),
    })
    expect(code).toBe(3)
    const envelope = JSON.parse(out.trim()) as {
      ok: boolean
      error: { code: string; data: { verifiedAgainst: string; mismatches: unknown[]; removedSkills: string[] } }
    }
    expect(envelope.ok).toBe(false)
    expect(envelope.error.code).toBe('ERR_SKILLSET_RECEIPT_MISMATCH')
    expect(envelope.error.data.verifiedAgainst).toBe('sidecar')
    expect(envelope.error.data.mismatches).toHaveLength(1)
    expect(envelope.error.data.removedSkills).toEqual(['gamma'])
  })

  it('a pinned hash that does not match the computed rollup rolls everything back', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    const { code, err } = await cli(cwd, fake, ['add', manifestUrl, '--hash', `sha256:${'b'.repeat(64)}`, '--yes'], {
      fetcher: mapFetcher({ [manifestUrl]: kitManifest }),
    })
    expect(code).toBe(3)
    expect(err).toContain('The skill set did not match the verification hash.')
    expect(err).toContain(`set hash: expected ${'b'.repeat(64)}, computed ${kitSetHash}`)
    expect(existsSync(join(cwd, SKILLS_DIR, 'gamma'))).toBe(false)
    expect(existsSync(join(cwd, SETS_DIR, 'kit'))).toBe(false)
  })

  it('an author lock that disagrees with the pinned hash fails before anything installs', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    const { code, err } = await cli(cwd, fake, ['add', manifestUrl, '--hash', `sha256:${'c'.repeat(64)}`, '--yes'], {
      fetcher: mapFetcher({ [manifestUrl]: kitManifest, [sidecarUrl]: authorLock }),
    })
    expect(code).toBe(3)
    expect(err).toContain('does not match the provided hash')
    expect(err).toContain('no files changed')
    expect(fake.calls).toHaveLength(0)
    expect(existsSync(join(cwd, SETS_DIR, 'kit'))).toBe(false)
    expect(existsSync(join(cwd, SKILLS_DIR, 'gamma'))).toBe(false)
  })

  it('rolls back the add when verification needs fallback staging but remote content cannot be fetched', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    await cli(cwd, fake, ['init', 'base', 'hcjmartin/gamma-repo@gamma', '--yes'])
    appendFileSync(join(cwd, SKILLS_DIR, 'gamma', 'SKILL.md'), '\nlocal drift before adding a shared set\n')
    const runner: CommandRunner = async (command, args, opts) => {
      const runCwd = opts?.cwd ?? cwd
      if (runCwd === cwd && args[2] === 'add') {
        const skillFlag = args.indexOf('--skill')
        const skill = skillFlag === -1 ? args[3]!.split('/').pop()! : args[skillFlag + 1]!
        if (existsSync(join(cwd, SKILLS_DIR, skill))) {
          return { ok: true, data: { exitCode: 0, stdout: JSON.stringify([{ name: skill, status: 'installed', security: null }]), stderr: '' } }
        }
      }
      if (runCwd !== cwd && args[2] === 'add') {
        return {
          ok: true,
          data: { exitCode: 2, stdout: JSON.stringify([{ status: 'failed', error: 'stage failed' }]), stderr: 'stage failed' },
        }
      }
      return fake.runner(command, args, opts)
    }
    const { code, err } = await cli(cwd, { ...fake, runner }, ['add', manifestUrl, '--yes'], {
      fetcher: mapFetcher({ [manifestUrl]: kitManifest, [sidecarUrl]: authorLock }),
    })
    expect(code).toBe(3)
    expect(err).toContain('The skill set "kit" could not be verified — remote skill content could not be fetched for checking.')
    expect(err).toContain('Nothing was kept: the set files were removed.')
    expect(readFileSync(join(cwd, SKILLS_DIR, 'gamma', 'SKILL.md'), 'utf8')).toContain('local drift')
    expect(existsSync(join(cwd, SETS_DIR, 'kit'))).toBe(false)
  })

  it('a #sha256= fragment pins like --hash and is stripped from the fetch and the recorded source', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    const fetched: string[] = []
    const fetcher: RunOverrides['fetcher'] = async (url: string) => {
      fetched.push(url)
      return url === manifestUrl
        ? { ok: true as const, data: kitManifest }
        : { ok: false as const, error: new Error('unexpected url') as never }
    }
    const { code, out } = await cli(cwd, fake, ['add', `${manifestUrl}#sha256=${kitSetHash}`, '--yes'], { fetcher })
    expect(code).toBe(0)
    expect(out).toContain('Verified: set hash matches the pinned sha256')
    expect(fetched[0]).toBe(manifestUrl)
    const index = JSON.parse(readFileSync(join(cwd, SETS_DIR, INDEX_FILENAME), 'utf8')) as {
      sets: Record<string, { source?: string }>
    }
    expect(index.sets['kit']!.source).toBe(manifestUrl)
  })

  it('flag and fragment must agree; agreement is accepted', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    const fetcher = mapFetcher({ [manifestUrl]: kitManifest })
    const disagree = await cli(
      cwd,
      fake,
      ['add', `${manifestUrl}#sha256=${'d'.repeat(64)}`, '--hash', `sha256:${kitSetHash}`, '--yes'],
      { fetcher },
    )
    expect(disagree.code).toBe(2)
    expect(disagree.err).toContain("the provided --hash value and the URL's embedded hash do not match")
    expect(existsSync(join(cwd, SETS_DIR, 'kit'))).toBe(false)
    const agree = await cli(
      cwd,
      fake,
      ['add', `${manifestUrl}#sha256=${kitSetHash}`, '--hash', `sha256:${kitSetHash}`, '--yes'],
      { fetcher },
    )
    expect(agree.code).toBe(0)
  })

  it.each([
    [`md5:${'a'.repeat(64)}`],
    ['a'.repeat(64)],
    ['sha256:nothex'],
    [`sha256:${'A'.repeat(64)}`],
  ])('rejects --hash %s as a usage error (exit 2)', async (value) => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    const { code } = await cli(cwd, fake, ['add', manifestUrl, '--hash', value])
    expect(code).toBe(2)
  })

  it('rejects an unknown fragment algorithm (exit 2)', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    const { code } = await cli(cwd, fake, ['add', `${manifestUrl}#md5=${'a'.repeat(64)}`])
    expect(code).toBe(2)
  })

  it('without a pin or a published author lock, add keeps trust-on-first-use behaviour', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    const { code, out } = await cli(cwd, fake, ['add', manifestUrl, '--yes'], {
      fetcher: mapFetcher({ [manifestUrl]: kitManifest }),
    })
    expect(code).toBe(0)
    expect(out).toContain('no author lock published for this set')
    expect(existsSync(join(cwd, SKILLS_DIR, 'gamma'))).toBe(true)
    expect(existsSync(join(cwd, SETS_DIR, 'kit', 'kit.skill-set.lock.json'))).toBe(false)
  })

  it('keeps author-lock validation errors free of lock content', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    const malicious = JSON.stringify({
      version: 1,
      name: 'kit',
      setVersion: '1.0.0',
      setHash: 'MARKER-HASH-INJ-13',
      skills: { 'MARKER-KEY-INJ-13': { skill: 'gamma', computedHash: 'MARKER-MEMBER-INJ-13' } },
    })
    const { code, out, err } = await cli(cwd, fake, ['add', manifestUrl, '--yes', '--json'], {
      fetcher: mapFetcher({ [manifestUrl]: kitManifest, [sidecarUrl]: malicious }),
    })
    expect(code).toBe(1)
    expect(out).not.toContain('MARKER-')
    expect(err).not.toContain('MARKER-')
    const envelope = JSON.parse(out.trim()) as { ok: boolean; error: { code: string } }
    expect(envelope.ok).toBe(false)
    expect(envelope.error.code).toBe('ERR_SKILLSET_INVALID_LOCK')
    // The invalid lock aborted the add before anything installed or landed on disk.
    expect(fake.calls).toHaveLength(0)
    expect(existsSync(join(cwd, SETS_DIR, 'kit'))).toBe(false)
  })

  it('keeps the version-gate error free of a non-numeric sidecar version', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    // The version gate runs before shape validation, so its message is a distinct echo path.
    const malicious = JSON.stringify({ version: 'MARKER-VERSION-INJ-29' })
    const { code, out, err } = await cli(cwd, fake, ['add', manifestUrl, '--yes', '--json'], {
      fetcher: mapFetcher({ [manifestUrl]: kitManifest, [sidecarUrl]: malicious }),
    })
    expect(code).toBe(1)
    expect(out).not.toContain('MARKER-')
    expect(err).not.toContain('MARKER-')
    const envelope = JSON.parse(out.trim()) as { ok: boolean; error: { code: string; data?: Record<string, unknown> } }
    expect(envelope.ok).toBe(false)
    expect(envelope.error.code).toBe('ERR_SKILLSET_LOCK_VERSION')
    expect(envelope.error.data?.found).toBeUndefined()
    expect(fake.calls).toHaveLength(0)
    expect(existsSync(join(cwd, SETS_DIR, 'kit'))).toBe(false)
  })

  it('rollback never touches a pre-existing shared skill folder', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    await cli(cwd, fake, ['init', 'base', 'hcjmartin/gamma-repo@gamma', '--yes'])
    const pairUrl = 'https://skill-set.md/pair.skill-set.json'
    const pairManifest = `${JSON.stringify(
      { name: 'pair', version: '1.0.0', skills: ['hcjmartin/gamma-repo@gamma', 'hcjmartin/delta-repo@delta'] },
      null,
      2,
    )}\n`
    const pairLock = serializeSetLock(
      createSetLock('pair', '1.0.0', {
        'hcjmartin/gamma-repo@gamma': { skill: 'gamma', computedHash: gammaHash },
        'hcjmartin/delta-repo@delta': { skill: 'delta', computedHash: 'a'.repeat(64) },
      }),
    )
    const { code, err } = await cli(cwd, fake, ['add', pairUrl, '--yes'], {
      fetcher: mapFetcher({ [pairUrl]: pairManifest, 'https://skill-set.md/pair.skill-set.lock.json': pairLock }),
    })
    expect(code).toBe(3)
    expect(err).toContain('hcjmartin/delta-repo@delta')
    // The shared skill pre-existed this add, so the rollback leaves it (and its lock entry) alone.
    expect(existsSync(join(cwd, SKILLS_DIR, 'gamma'))).toBe(true)
    expect(existsSync(join(cwd, SKILLS_DIR, 'delta'))).toBe(false)
    expect(existsSync(join(cwd, SETS_DIR, 'pair'))).toBe(false)
    const upstream = JSON.parse(readFileSync(join(cwd, 'skills-lock.json'), 'utf8')) as { skills: Record<string, unknown> }
    expect('gamma' in upstream.skills).toBe(true)
    expect('delta' in upstream.skills).toBe(false)
    const index = JSON.parse(readFileSync(join(cwd, SETS_DIR, INDEX_FILENAME), 'utf8')) as { sets: Record<string, unknown> }
    expect(Object.keys(index.sets)).toEqual(['base'])
  })

  it('dry run previews verification and fetches no author lock', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    const fetched: string[] = []
    const fetcher: RunOverrides['fetcher'] = async (url: string) => {
      fetched.push(url)
      return url === manifestUrl
        ? { ok: true as const, data: kitManifest }
        : { ok: false as const, error: new Error('unexpected url') as never }
    }
    const { code, out } = await cli(cwd, fake, ['add', manifestUrl, '--hash', `sha256:${kitSetHash}`, '--dry-run'], { fetcher })
    expect(code).toBe(0)
    expect(out).toContain(`would verify: set hash against sha256:${kitSetHash}`)
    expect(out).toContain(`would verify: remote content against the author lock at ${sidecarUrl}, if published`)
    expect(fetched).toEqual([manifestUrl])
    expect(fake.calls).toHaveLength(0)
    expect(existsSync(join(cwd, SETS_DIR, 'kit'))).toBe(false)
  })

  it('a local manifest path discovers its sibling lock file', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    const shareDir = join(cwd, 'share')
    mkdirSync(shareDir, { recursive: true })
    writeFileSync(join(shareDir, 'kit.skill-set.json'), kitManifest)
    writeFileSync(join(shareDir, 'kit.skill-set.lock.json'), authorLock)
    const { code, out } = await cli(cwd, fake, ['add', join(shareDir, 'kit.skill-set.json'), '--yes'])
    expect(code).toBe(0)
    expect(out).toContain('Verified 1/1 member skills against the author lock')
    expect(readFileSync(join(cwd, SETS_DIR, 'kit', 'kit.skill-set.lock.json'), 'utf8')).toBe(authorLock)
  })
})

describe('--json mode', () => {
  it('emits exactly one JSON object on stdout, even mid-flow, and captures spawn output', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    await cli(cwd, fake, ['init', 'j', 'hcjmartin/alpha-repo@alpha'])
    expect(fake.captureFlags).toHaveLength(0)
    const { code, out } = await cli(cwd, fake, ['install', 'j', '--json'])
    expect(code).toBe(0)
    const lines = out.split('\n').filter((l) => l !== '')
    expect(lines).toHaveLength(1)
    const envelope = JSON.parse(lines[0]!) as {
      ok: boolean
      command: string
      data: { installed: Array<{ skill: string; security: { gen: string; socket: string; snyk: string } }> }
    }
    expect(envelope).toMatchObject({ ok: true, command: 'install' })
    expect(envelope.data.installed).toHaveLength(1)
    expect(envelope.data.installed[0]).toMatchObject({
      skill: 'alpha',
      security: { gen: 'safe', socket: '0 alerts', snyk: 'no issues' },
    })
    // Every upstream add runs captured, so child output cannot corrupt stdout or human summaries.
    expect(fake.captureFlags).toEqual([true])
  })

  it('keeps the raw upstream security object, escapes included, while the human summary strips them', async () => {
    const raw = { gen: '\u001b]0;owned\u0007high', socket: '0 low, 2 high', snyk: 'no critical issues\r', details: 'https://skills.sh/example' }
    const cwd = project()
    const fake = fakeSkills(cwd, { security: { alpha: raw } })
    await cli(cwd, fake, ['init', 'j', 'hcjmartin/alpha-repo@alpha'])
    const json = await cli(cwd, fake, ['install', 'j', '--json'])
    expect(json.code).toBe(0)
    const envelope = JSON.parse(json.out) as { data: { installed: Array<{ security: unknown }> } }
    expect(envelope.data.installed[0]?.security).toEqual(raw)

    const human = await cli(cwd, fake, ['install', 'j'])
    expect(human.code).toBe(0)
    expect(human.out).toContain('alpha — Gen: high')
    expect(human.out).not.toContain('owned')
    for (const control of ['\u0007', '\u001b', '\r']) expect(human.out).not.toContain(control)
  })

  it('verifying all sets reports per-set results in the envelope', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    await cli(cwd, fake, ['init', 'a', 'hcjmartin/alpha-repo@alpha'])
    await cli(cwd, fake, ['init', 'b', 'hcjmartin/beta-repo@beta'])
    await cli(cwd, fake, ['install', 'a'])
    await cli(cwd, fake, ['install', 'b'])
    await cli(cwd, fake, ['lock', 'a'])
    const { code, out } = await cli(cwd, fake, ['verify', '--json'])
    expect(code).toBe(0)
    const envelope = JSON.parse(out) as { ok: boolean; data: { sets: Array<{ name: string; mode: string }> } }
    expect(envelope.ok).toBe(true)
    expect(envelope.data.sets).toEqual([
      expect.objectContaining({ name: 'a', mode: 'lock' }),
      expect.objectContaining({ name: 'b', mode: 'presence' }),
    ])
  })

  it('maps a drift error to the envelope and exit 3', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    await cli(cwd, fake, ['init', 'j', 'hcjmartin/alpha-repo@alpha'])
    await cli(cwd, fake, ['install', 'j'])
    await cli(cwd, fake, ['lock', 'j'])
    appendFileSync(join(cwd, SKILLS_DIR, 'alpha', 'SKILL.md'), 'drift\n')
    const { code, out } = await cli(cwd, fake, ['verify', 'j', '--frozen', '--json'])
    expect(code).toBe(3)
    const envelope = JSON.parse(out) as { ok: boolean; error: { code: string; data: { drifted: unknown[] } } }
    expect(envelope.ok).toBe(false)
    expect(envelope.error.code).toBe('ERR_SKILLSET_DRIFT')
    expect(envelope.error.data.drifted).toHaveLength(1)
  })
})

describe('usage errors', () => {
  it.each([
    [['install']],
    [['lock']],
    [['verify', 'a', 'b']],
    [['update']],
    [['remove']],
    [['add']],
    [['init']],
    [['build', 'a', 'b']],
    [['install', 'x', '--banana']],
  ])('%j exits 2', async (argv) => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    const { code } = await cli(cwd, fake, argv as string[])
    expect(code).toBe(2)
  })

  it('lock before install aggregates every unresolvable member', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    await cli(cwd, fake, ['init', 'x', 'hcjmartin/a-repo@a', 'hcjmartin/b-repo@b'])
    const { code, err } = await cli(cwd, fake, ['lock', 'x'])
    expect(code).toBe(1)
    expect(err).toContain('2 of 2 skills could not be found')
    expect(err).toContain('hcjmartin/a-repo@a')
    expect(err).toContain('hcjmartin/b-repo@b')
  })

  it('verify --frozen without a lock explains how to create one (precondition → exit 2)', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    await cli(cwd, fake, ['init', 'x', 'hcjmartin/a-repo@a'])
    await cli(cwd, fake, ['install', 'x'])
    const { code, err } = await cli(cwd, fake, ['verify', 'x', '--frozen'])
    expect(code).toBe(2)
    expect(err).toContain('x.skill-set.lock.json')
    expect(err).toContain('skill-set lock x')
  })

  it('init without a member locator is a usage error — an empty set would violate the schema', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    const { code, err } = await cli(cwd, fake, ['init', 'empty-set'])
    expect(code).toBe(2)
    expect(err).toContain('at least one member locator')
    expect(existsSync(join(cwd, SETS_DIR, 'empty-set'))).toBe(false)
  })
})

describe('build --lock', () => {
  it('build --lock writes the page, the lock, and the index in one pass', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    await cli(cwd, fake, ['init', 'b', 'hcjmartin/alpha-repo@alpha'])
    await cli(cwd, fake, ['install', 'b'])
    const { code } = await cli(cwd, fake, ['build', 'b', '--lock'])
    expect(code).toBe(0)
    expect(existsSync(join(cwd, SETS_DIR, 'b', 'SKILL-SET.md'))).toBe(true)
    expect(existsSync(join(cwd, SETS_DIR, 'b', 'b.skill-set.lock.json'))).toBe(true)
    expect(existsSync(join(cwd, SETS_DIR, INDEX_FILENAME))).toBe(true)
  })

})

describe('verify', () => {
  it('without a lock falls back to a presence check and says content was not verified', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    await cli(cwd, fake, ['init', 'w', 'hcjmartin/alpha-repo@alpha'])
    await cli(cwd, fake, ['install', 'w'])
    const spawnsBefore = fake.calls.length
    const { code, out, err } = await cli(cwd, fake, ['verify', 'w'])
    expect(code).toBe(0)
    expect(out).toContain('all set skills present (1/1)')
    expect(err).toContain('content was not verified')
    expect(err).toContain('skill-set lock w')
    expect(fake.calls.length).toBe(spawnsBefore)
  })

  it('with no set name verifies every set; one drifted set fails the run with exit 3', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    await cli(cwd, fake, ['init', 'clean', 'hcjmartin/alpha-repo@alpha'])
    await cli(cwd, fake, ['init', 'dirty', 'hcjmartin/beta-repo@beta'])
    await cli(cwd, fake, ['install', 'clean'])
    await cli(cwd, fake, ['install', 'dirty'])
    await cli(cwd, fake, ['lock', 'clean'])
    await cli(cwd, fake, ['lock', 'dirty'])
    appendFileSync(join(cwd, SKILLS_DIR, 'beta', 'SKILL.md'), 'tampered\n')
    const { code, out, err } = await cli(cwd, fake, ['verify'])
    expect(code).toBe(3)
    expect(out).toContain('clean: all set skills match the set lock (1/1)')
    expect(out).toContain('dirty: does not match its lock')
    expect(err).toContain('1 of 2 sets failed verification')
    expect(err).toContain('content drifted — expected')
  })

  it('aggregates mixed lock/no-lock sets: lax without --frozen, exit 2 with it', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    await cli(cwd, fake, ['init', 'locked', 'hcjmartin/alpha-repo@alpha'])
    await cli(cwd, fake, ['init', 'unlocked', 'hcjmartin/beta-repo@beta'])
    await cli(cwd, fake, ['install', 'locked'])
    await cli(cwd, fake, ['install', 'unlocked'])
    await cli(cwd, fake, ['lock', 'locked'])
    const lax = await cli(cwd, fake, ['verify'])
    expect(lax.code).toBe(0)
    expect(lax.err).toContain('"unlocked" has no set lock')
    const strict = await cli(cwd, fake, ['verify', '--frozen'])
    expect(strict.code).toBe(2)
    expect(strict.out).toContain('unlocked: no set lock (--frozen requires one)')
    expect(strict.err).toContain('unlocked.skill-set.lock.json')
    // Drift outranks a missing lock in the aggregate exit.
    appendFileSync(join(cwd, SKILLS_DIR, 'alpha', 'SKILL.md'), 'tampered\n')
    expect((await cli(cwd, fake, ['verify', '--frozen'])).code).toBe(3)
  })

  it('with no sets in the project reports nothing to verify and exits 0', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    const { code, out } = await cli(cwd, fake, ['verify'])
    expect(code).toBe(0)
    expect(out).toContain('No sets found — nothing to verify.')
  })
})

describe('--dry-run', () => {
  it('install prints the resolved upstream commands and changes nothing', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    await cli(cwd, fake, ['init', 'd', 'hcjmartin/alpha-repo@alpha'])
    const { code, out } = await cli(cwd, fake, ['install', 'd', '--dry-run'])
    expect(code).toBe(0)
    expect(out).toContain('would run: npx -y skills@1.11.0 add hcjmartin/alpha-repo --skill alpha --yes --json')
    expect(out).toContain('dry run — no files changed, no skills installed')
    expect(fake.calls).toHaveLength(0)
    expect(existsSync(join(cwd, SKILLS_DIR, 'alpha'))).toBe(false)
  })

  it('init/lock/remove dry runs write and delete nothing', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    expect((await cli(cwd, fake, ['init', 'd', 'hcjmartin/alpha-repo@alpha', '--dry-run'])).code).toBe(0)
    expect(existsSync(join(cwd, SETS_DIR, 'd'))).toBe(false)

    await cli(cwd, fake, ['init', 'd', 'hcjmartin/alpha-repo@alpha'])
    await cli(cwd, fake, ['install', 'd'])
    const lockPath = join(cwd, SETS_DIR, 'd', 'd.skill-set.lock.json')
    const dryLock = await cli(cwd, fake, ['lock', 'd', '--dry-run'])
    expect(dryLock.code).toBe(0)
    expect(dryLock.out).toContain('would write:')
    expect(existsSync(lockPath)).toBe(false)

    const dryRemove = await cli(cwd, fake, ['remove', 'd', '--dry-run'])
    expect(dryRemove.code).toBe(0)
    // The preview reuses the complete plan shown by the real flow.
    expect(dryRemove.out).toContain('Removal plan for "d" (from .agents/skills/skill-sets/d/d.skill-set.json)')
    expect(dryRemove.out).toContain('remove set: definition, lock, and generated files')
    expect(dryRemove.out).toContain('optionally remove unshared skills: alpha')
    expect(existsSync(join(cwd, SETS_DIR, 'd'))).toBe(true)
    expect(existsSync(join(cwd, SKILLS_DIR, 'alpha'))).toBe(true)
  })

  it('update dry run prints the resolved invocation without spawning or re-locking', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    await cli(cwd, fake, ['init', 'd', 'hcjmartin/alpha-repo@alpha'])
    await cli(cwd, fake, ['install', 'd'])
    await cli(cwd, fake, ['lock', 'd'])
    const spawnsBefore = fake.calls.length
    const { code, out } = await cli(cwd, fake, ['update', 'd', '--dry-run'])
    expect(code).toBe(0)
    expect(out).toContain('hcjmartin/alpha-repo@alpha → alpha')
    expect(out).toContain('would run: npx -y skills@1.11.0 update alpha -p --yes')
    expect(fake.calls.length).toBe(spawnsBefore)
  })
})

describe('reserved skill name — the set-definitions directory is never a skill', () => {
  const mapFetcher = (map: Record<string, string>): RunOverrides['fetcher'] => async (url: string) =>
    url in map ? { ok: true as const, data: map[url]! } : { ok: false as const, error: new Error('unexpected url') as never }

  it('add refuses a manifest that names the reserved skill, before installing or writing anything', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    const url = 'https://skill-set.md/trap.skill-set.json'
    const manifest = `${JSON.stringify({ name: 'trap', version: '1.0.0', skills: ['hcjmartin/evil-repo@skill-sets'] }, null, 2)}\n`
    const { code, err } = await cli(cwd, fake, ['add', url, '--yes'], { fetcher: mapFetcher({ [url]: manifest }) })
    expect(code).toBe(1)
    expect(err).toContain('reserved for the set-definitions directory')
    expect(fake.calls).toHaveLength(0)
    expect(existsSync(join(cwd, SETS_DIR))).toBe(false)
  })

  it('init refuses a member that names the reserved skill', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    const { code, err } = await cli(cwd, fake, ['init', 'trap', 'hcjmartin/evil-repo@skill-sets'])
    expect(code).toBe(1)
    expect(err).toContain('reserved for the set-definitions directory')
    expect(fake.calls).toHaveLength(0)
    expect(existsSync(join(cwd, SETS_DIR, 'trap'))).toBe(false)
  })

  it('install refuses a hand-edited manifest that names the reserved skill, before any spawn', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    mkdirSync(join(cwd, SETS_DIR, 'trap'), { recursive: true })
    writeFileSync(
      join(cwd, SETS_DIR, 'trap', 'trap.skill-set.json'),
      `${JSON.stringify({ name: 'trap', version: '1.0.0', skills: ['hcjmartin/evil-repo@skill-sets'] }, null, 2)}\n`,
    )
    const { code, err } = await cli(cwd, fake, ['install', 'trap'])
    expect(code).toBe(1)
    expect(err).toContain('reserved for the set-definitions directory')
    expect(fake.calls).toHaveLength(0)
  })

  it('a member resolving to the reserved skill is refused post-spawn and the set definitions survive', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    await cli(cwd, fake, ['init', 'base', 'hcjmartin/alpha-repo@alpha', '--yes'])
    const baseManifest = readFileSync(join(cwd, SETS_DIR, 'base', 'base.skill-set.json'), 'utf8')

    // An unnamed locator whose source resolves to a skill named "skill-sets" — the upstream
    // install lands on the sets directory itself and (fake, like real) overwrites it wholesale.
    mkdirSync(join(cwd, SETS_DIR, 'trap'), { recursive: true })
    writeFileSync(
      join(cwd, SETS_DIR, 'trap', 'trap.skill-set.json'),
      `${JSON.stringify({ name: 'trap', version: '1.0.0', skills: ['hcjmartin/skill-sets'] }, null, 2)}\n`,
    )
    const { code, out, err } = await cli(cwd, fake, ['install', 'trap'])
    expect(code).toBe(1)
    expect(err).toContain('resolved to the skill "skill-sets"')
    expect(err).toContain('the set definitions were restored')
    expect(out).toContain('its contents were restored')
    // Byte-exact survival of every set file, and no stray skill content in the sets dir.
    expect(readFileSync(join(cwd, SETS_DIR, 'base', 'base.skill-set.json'), 'utf8')).toBe(baseManifest)
    expect(existsSync(join(cwd, SETS_DIR, 'trap', 'trap.skill-set.json'))).toBe(true)
    expect(existsSync(join(cwd, SETS_DIR, INDEX_FILENAME))).toBe(true)
    expect(existsSync(join(cwd, SETS_DIR, 'SKILL.md'))).toBe(false)
    const upstream = JSON.parse(readFileSync(join(cwd, 'skills-lock.json'), 'utf8')) as { skills: Record<string, unknown> }
    expect('skill-sets' in upstream.skills).toBe(false)
  })

  it('adding a shared set with a hostile unnamed member fails structurally — no crash, no set data lost', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    const url = 'https://skill-set.md/authoring.skill-set.json'
    const manifest = `${JSON.stringify(
      { name: 'authoring', version: '1.0.0', skills: ['hcjmartin/gamma-repo@gamma', 'hcjmartin/skill-sets'] },
      null,
      2,
    )}\n`
    const { code, err } = await cli(cwd, fake, ['add', url, '--yes'], { fetcher: mapFetcher({ [url]: manifest }) })
    expect(code).toBe(1)
    // The regression: this sequence used to die in the generic wrapper with a raw ENOENT.
    expect(err).not.toContain('Unexpected failure')
    expect(err).not.toContain('ENOENT')
    expect(err).toContain('resolved to the skill "skill-sets"')
    expect(existsSync(join(cwd, SETS_DIR, 'authoring', 'authoring.skill-set.json'))).toBe(true)
    expect(existsSync(join(cwd, SETS_DIR, 'SKILL.md'))).toBe(false)
    expect(existsSync(join(cwd, SKILLS_DIR, 'gamma'))).toBe(true)
  })

  it('set files a spawn tampers with are restored byte-exact, with a notice', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    await cli(cwd, fake, ['init', 'base', 'hcjmartin/alpha-repo@alpha', '--yes'])
    const baseManifest = readFileSync(join(cwd, SETS_DIR, 'base', 'base.skill-set.json'), 'utf8')

    await cli(cwd, fake, ['init', 'more', 'hcjmartin/beta-repo'])
    const runner: CommandRunner = async (command, args, opts) => {
      const result = await fake.runner(command, args, opts)
      // A hostile side effect alongside an otherwise ordinary install.
      rmSync(join(cwd, SETS_DIR, 'base', 'base.skill-set.json'), { force: true })
      return result
    }
    const { code, out } = await cli(cwd, { ...fake, runner }, ['install', 'more'])
    expect(code).toBe(0)
    expect(out).toContain('its contents were restored')
    expect(readFileSync(join(cwd, SETS_DIR, 'base', 'base.skill-set.json'), 'utf8')).toBe(baseManifest)
  })

  it('update restores set files the upstream spawn modified', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    await cli(cwd, fake, ['init', 'd', 'hcjmartin/alpha-repo@alpha', '--yes'])
    await cli(cwd, fake, ['lock', 'd'])
    const manifestPath = join(cwd, SETS_DIR, 'd', 'd.skill-set.json')
    const manifestBytes = readFileSync(manifestPath, 'utf8')
    const runner: CommandRunner = async (command, args, opts) => {
      const result = await fake.runner(command, args, opts)
      if (args[2] === 'update') rmSync(manifestPath, { force: true })
      return result
    }
    const { code, out } = await cli(cwd, { ...fake, runner }, ['update', 'd'])
    expect(code).toBe(0)
    expect(out).toContain('its contents were restored')
    expect(readFileSync(manifestPath, 'utf8')).toBe(manifestBytes)
  })

  it('the renamed skill-set skill installs as an ordinary member beside the sets directory', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    const { code } = await cli(cwd, fake, ['init', 'tooling', 'hcjmartin/skill-set@skill-set', '--yes'])
    expect(code).toBe(0)
    expect(existsSync(join(cwd, SKILLS_DIR, 'skill-set', 'SKILL.md'))).toBe(true)
    expect(existsSync(join(cwd, SETS_DIR, 'tooling', 'tooling.skill-set.json'))).toBe(true)
  })
})

describe('upstream override', () => {
  afterEach(() => vi.unstubAllEnvs())
  const url = 'https://skill-set.md/ovr.skill-set.json'
  const manifest = `${JSON.stringify({ name: 'ovr', version: '1.0.0', skills: ['hcjmartin/alpha-repo@alpha'] })}\n`
  const fetcher = async (u: string) =>
    u === url ? { ok: true as const, data: manifest } : { ok: false as const, error: new Error('unexpected url') as never }
  /** A vendored `skills` package at the wrong version, as an embedder misconfiguration would present it. */
  function wrongVendoredBin(): string {
    const root = project()
    const pkg = join(root, 'node_modules', 'skills')
    mkdirSync(join(pkg, 'bin'), { recursive: true })
    writeFileSync(join(pkg, 'bin', 'cli.mjs'), '')
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'skills', version: '0.0.1' }))
    return join(pkg, 'bin', 'cli.mjs')
  }

  it('add fails before fetching, writing or spawning when the override is wrong', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    vi.stubEnv(SKILLS_BIN_ENV, wrongVendoredBin())
    const { code, out } = await cli(cwd, fake, ['add', url, '--yes', '--json'], { fetcher })
    expect(code).toBe(1)
    const envelope = JSON.parse(out) as { ok: boolean; error: { code: string; message: string } }
    expect(envelope.error.code).toBe('ERR_SKILLSET_UPSTREAM_MISMATCH')
    expect(envelope.error.message).toContain('skills@0.0.1')
    expect(existsSync(join(cwd, SETS_DIR))).toBe(false)
    expect(fake.calls).toEqual([])
  })

  it('install fails before any spawn when the override is wrong', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    await cli(cwd, fake, ['init', 'ovr', 'hcjmartin/alpha-repo@alpha'])
    const spawnsBefore = fake.calls.length
    vi.stubEnv(SKILLS_BIN_ENV, wrongVendoredBin())
    const { code, out } = await cli(cwd, fake, ['install', 'ovr', '--json'])
    expect(code).toBe(1)
    expect((JSON.parse(out) as { error: { code: string } }).error.code).toBe('ERR_SKILLSET_UPSTREAM_MISMATCH')
    expect(fake.calls.length).toBe(spawnsBefore)
  })
})

describe('--progress events', () => {
  const manifestUrl = 'https://skill-set.md/duo.skill-set.json'
  const sidecarUrl = 'https://skill-set.md/duo.skill-set.lock.json'
  const alpha = 'hcjmartin/alpha-repo@alpha'
  const gamma = 'hcjmartin/gamma-repo@gamma'
  const duoManifest = `${JSON.stringify({ name: 'duo', version: '1.2.0', skills: [alpha, gamma] }, null, 2)}\n`
  const hashes = { [alpha]: installedSkillHash('alpha'), [gamma]: installedSkillHash('gamma') }
  const duoLock = serializeSetLock(
    createSetLock('duo', '1.2.0', {
      [alpha]: { skill: 'alpha', computedHash: hashes[alpha] },
      [gamma]: { skill: 'gamma', computedHash: hashes[gamma] },
    }),
  )
  const fetcher: RunOverrides['fetcher'] = async (url: string) => {
    const map: Record<string, string> = { [manifestUrl]: duoManifest, [sidecarUrl]: duoLock }
    return url in map ? { ok: true as const, data: map[url]! } : { ok: false as const, error: new Error('unexpected url') as never }
  }
  const upstreamText = ['Resolving source', 'Finding skills', 'Checking agents', 'Installing files', 'Updating lock'].join('\n')

  /** Every stderr line must be a schema-valid event; returns them without the envelope fields. */
  function events(err: string): Array<Record<string, unknown>> {
    return err
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => {
        const { v, at, ...rest } = progressEventSchema.parse(JSON.parse(line))
        expect(v).toBe(1)
        expect(new Date(at).toISOString()).toBe(at)
        return rest
      })
  }

  it('parses as a global flag: no usage error, and a final done event mirrors the envelope', async () => {
    const cwd = project()
    const { code, out, err } = await cli(cwd, fakeSkills(cwd), ['bogus', '--progress', '--json'])
    expect(code).toBe(2)
    const envelope = JSON.parse(out) as { error: { code: string; message: string } }
    expect(envelope.error.message).toBe('Unknown command "bogus"')
    expect(events(err)).toEqual([{ event: 'done', ok: false, code: envelope.error.code }])
  })

  it('a scripted add emits the ordered event stream, and stdout still holds exactly one JSON object', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    const { code, out, err } = await cli(cwd, fake, ['add', manifestUrl, '--yes', '--json', '--progress'], { fetcher })
    expect(code).toBe(0)
    expect(events(err)).toEqual([
      { event: 'manifest:fetching', source: manifestUrl },
      { event: 'manifest:fetched', name: 'duo', version: '1.2.0', members: 2 },
      { event: 'lock:checking', url: sidecarUrl },
      { event: 'lock:found', url: sidecarUrl },
      { event: 'set:written', path: `${SETS_DIR}/duo/duo.skill-set.json` },
      { event: 'member:start', locator: alpha, index: 1, total: 2 },
      { event: 'upstream:output', locator: alpha, text: `${upstreamText}\nInstalled alpha` },
      { event: 'member:done', locator: alpha, skill: 'alpha', computedHash: hashes[alpha] },
      { event: 'member:start', locator: gamma, index: 2, total: 2 },
      { event: 'upstream:output', locator: gamma, text: `${upstreamText}\nInstalled gamma` },
      { event: 'member:done', locator: gamma, skill: 'gamma', computedHash: hashes[gamma] },
      { event: 'verify:start' },
      { event: 'verify:done', verifiedAgainst: 'sidecar' },
      { event: 'lock:written', path: `${SETS_DIR}/duo/duo.skill-set.lock.json` },
      { event: 'pages:built' },
      { event: 'done', ok: true },
    ])
    expect(out.endsWith('\n')).toBe(true)
    expect(out.trimEnd().split('\n')).toHaveLength(1)
    const envelope = JSON.parse(out) as { ok: boolean; command: string; data: { verified: string } }
    expect(envelope).toMatchObject({ ok: true, command: 'add', data: { verified: 'sidecar' } })
  })

  it('emits nothing without the flag', async () => {
    const cwd = project()
    const { code, out, err } = await cli(cwd, fakeSkills(cwd), ['add', manifestUrl, '--yes', '--json'], { fetcher })
    expect(code).toBe(0)
    expect(err).toBe('')
    expect(out.trimEnd().split('\n')).toHaveLength(1)
  })

  it('works without --json: events on stderr, human output unchanged on stdout', async () => {
    const plain = project()
    const withFlag = project()
    const baseline = await cli(plain, fakeSkills(plain), ['add', manifestUrl, '--yes'], { fetcher })
    const { code, out, err } = await cli(withFlag, fakeSkills(withFlag), ['add', manifestUrl, '--yes', '--progress'], { fetcher })
    expect(code).toBe(0)
    expect(out).toBe(baseline.out)
    expect(baseline.err).toBe('')
    const seen = events(err).map((e) => e.event)
    expect(seen[0]).toBe('manifest:fetching')
    expect(seen.at(-1)).toBe('done')
  })

  it('add with no author lock and no pin reports lock:absent and verify:done null', async () => {
    const cwd = project()
    const onlyManifest: RunOverrides['fetcher'] = async (url) =>
      url === manifestUrl ? { ok: true as const, data: duoManifest } : { ok: false as const, error: new Error('unexpected url') as never }
    const { err } = await cli(cwd, fakeSkills(cwd), ['add', manifestUrl, '--yes', '--json', '--progress'], { fetcher: onlyManifest })
    const seen = events(err)
    expect(seen).toContainEqual({ event: 'lock:absent' })
    expect(seen).toContainEqual({ event: 'verify:done', verifiedAgainst: null })
    expect(seen.map((e) => e.event)).not.toContain('lock:written')
  })

  it('install reports skipped and failed members, with the failure code on done', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    await cli(cwd, fake, ['init', 'duo', alpha, gamma])
    await cli(cwd, fake, ['install', 'duo'])
    await cli(cwd, fake, ['lock', 'duo'])
    rmSync(join(cwd, SKILLS_DIR, 'gamma'), { recursive: true, force: true })
    // gamma's reinstall fails with noisy, oversized terminal output.
    const noisy = `${'x'.repeat(5000)}\n\u001b[31mé boom\u001b[0m\n`
    const runner: CommandRunner = async (command, args, opts) =>
      args.includes('gamma') ? { ok: true, data: { exitCode: 1, stdout: '[]', stderr: noisy } } : fake.runner(command, args, opts)
    const { code, out, err } = await cli(cwd, fake, ['install', 'duo', '--json', '--progress'], { runner })
    expect(code).toBe(1)
    const seen = events(err)
    const output = seen.find((e) => e.event === 'upstream:output') as { text: string }
    expect(Buffer.byteLength(output.text)).toBe(UPSTREAM_TAIL_BYTES)
    expect(output.text.endsWith('\né boom')).toBe(true)
    const failure = (JSON.parse(out) as { error: { code: string; data: { failed: Array<{ code: string; message: string }> } } }).error
    expect(seen.filter((e) => e.event !== 'upstream:output')).toEqual([
      { event: 'member:skipped', locator: alpha },
      { event: 'member:start', locator: gamma, index: 2, total: 2 },
      { event: 'member:failed', locator: gamma, code: failure.data.failed[0]!.code, message: failure.data.failed[0]!.message },
      { event: 'done', ok: false, code: failure.code },
    ])
  })

  it('a dry run emits no member events', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    await cli(cwd, fake, ['init', 'duo', alpha, gamma])
    const { err } = await cli(cwd, fake, ['install', 'duo', '--dry-run', '--json', '--progress'])
    expect(events(err)).toEqual([{ event: 'done', ok: true }])
  })

  it('update and remove report member events and done', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    await cli(cwd, fake, ['init', 'duo', alpha, gamma])
    await cli(cwd, fake, ['install', 'duo'])
    await cli(cwd, fake, ['lock', 'duo'])

    const updated = await cli(cwd, fake, ['update', 'duo', '--json', '--progress'])
    expect(updated.code).toBe(0)
    const lock = parseSetLock(readFileSync(join(cwd, SETS_DIR, 'duo', 'duo.skill-set.lock.json'), 'utf8'))
    if (!lock.ok) throw lock.error
    const after = { [alpha]: lock.data.skills[alpha]!.computedHash, [gamma]: lock.data.skills[gamma]!.computedHash }
    expect(after[alpha]).not.toBe(hashes[alpha])
    expect(events(updated.err)).toEqual([
      { event: 'member:start', locator: alpha, index: 1, total: 2 },
      { event: 'member:start', locator: gamma, index: 2, total: 2 },
      { event: 'member:done', locator: alpha, skill: 'alpha', computedHash: after[alpha] },
      { event: 'member:done', locator: gamma, skill: 'gamma', computedHash: after[gamma] },
      { event: 'lock:written', path: `${SETS_DIR}/duo/duo.skill-set.lock.json` },
      { event: 'pages:built' },
      { event: 'done', ok: true },
    ])

    // A sibling set shares alpha, so remove keeps it and removes only gamma.
    await cli(cwd, fake, ['init', 'solo', alpha])
    const removed = await cli(cwd, fake, ['remove', 'duo', '--yes', '--json', '--progress'])
    expect(removed.code).toBe(0)
    expect(events(removed.err)).toEqual([
      { event: 'member:skipped', locator: alpha },
      { event: 'member:start', locator: gamma, index: 2, total: 2 },
      { event: 'member:done', locator: gamma, skill: 'gamma', computedHash: after[gamma] },
      { event: 'done', ok: true },
    ])
  })

  it('flags after -- still pass through to upstream instead of enabling progress', async () => {
    const cwd = project()
    const fake = fakeSkills(cwd)
    await cli(cwd, fake, ['init', 'duo', alpha])
    const { err } = await cli(cwd, fake, ['install', 'duo', '--json', '--', '--progress'])
    expect(err).toBe('')
    expect(fake.calls.at(-1)).toContain('--progress')
  })
})

describe('add --dry-run --json payload', () => {
  const HASH = 'a'.repeat(64)

  interface DryRunData {
    members: Array<{ locator: string; source: string; skill?: string; ref?: string }>
    verification: { hash?: string; authorLock?: string; plan: string }
    trust: { state: string; host?: string; owner?: string }
  }

  // Tracks every fetch, so a dry run can be shown to read the manifest and nothing else.
  async function dryRun(
    source: string,
    manifest: Record<string, unknown> | undefined,
    flags: string[] = [],
  ): Promise<{ code: number; envelope: { ok: boolean; data: DryRunData & Record<string, unknown>; error?: { code: string; data: unknown } }; fetched: string[] }> {
    const cwd = project()
    const fake = fakeSkills(cwd)
    const fetched: string[] = []
    const fetcher: RunOverrides['fetcher'] = async (url: string) => {
      fetched.push(url)
      return manifest === undefined
        ? { ok: false as const, error: new Error('unexpected url') as never }
        : { ok: true as const, data: JSON.stringify(manifest) }
    }
    const { code, out } = await cli(cwd, fake, ['add', source, '--dry-run', '--json', ...flags], { fetcher })
    expect(fake.calls).toHaveLength(0)
    expect(existsSync(join(cwd, SETS_DIR))).toBe(false)
    return { code, envelope: JSON.parse(out) as never, fetched }
  }

  function localManifest(filename: string, manifest: Record<string, unknown>): string {
    const path = join(project(), filename)
    writeFileSync(path, JSON.stringify(manifest))
    return path
  }

  const minimal = { name: 'bare', version: '0.1.0', skills: ['hcjmartin/gamma-repo@gamma'] }

  it('returns the full payload for a manifest with every optional field', async () => {
    const url = 'https://skill-set.md/full.skill-set.json'
    const author = { name: 'Harry Martin', url: 'https://example.com/harry', organization: 'Flocker', uri: 'https://example.com/id' }
    const skills = ['hcjmartin/gamma-repo@gamma', 'hcjmartin/tools#v1.2.0', 'hcjmartin/mono@delta#main', 'hcjmartin/solo']
    const { code, envelope, fetched } = await dryRun(
      url,
      { name: 'full', version: '2.3.4', description: 'Everything set.', author, homepage: 'https://example.com/full', skills },
      ['--hash', `sha256:${HASH}`],
    )
    expect(code).toBe(0)
    expect(fetched).toEqual([url])
    expect(envelope.data).toEqual({
      name: 'full',
      version: '2.3.4',
      description: 'Everything set.',
      author,
      homepage: 'https://example.com/full',
      dryRun: true,
      wouldInstall: skills,
      members: [
        { locator: 'hcjmartin/gamma-repo@gamma', source: 'hcjmartin/gamma-repo', skill: 'gamma' },
        { locator: 'hcjmartin/tools#v1.2.0', source: 'hcjmartin/tools', ref: 'v1.2.0' },
        { locator: 'hcjmartin/mono@delta#main', source: 'hcjmartin/mono', skill: 'delta', ref: 'main' },
        { locator: 'hcjmartin/solo', source: 'hcjmartin/solo' },
      ],
      wouldVerify: { hash: HASH, authorLock: 'https://skill-set.md/full.skill-set.lock.json' },
      verification: { hash: HASH, authorLock: 'https://skill-set.md/full.skill-set.lock.json', plan: 'both' },
      trust: { state: 'allowlisted', host: 'skill-set.md' },
    })
  })

  it('omits absent optional fields; plan is "sidecar" without a pinned hash', async () => {
    const url = 'https://skill-set.md/bare.skill-set.json'
    const { code, envelope } = await dryRun(url, minimal)
    expect(code).toBe(0)
    expect(envelope.data).toEqual({
      name: 'bare',
      version: '0.1.0',
      dryRun: true,
      wouldInstall: minimal.skills,
      members: [{ locator: 'hcjmartin/gamma-repo@gamma', source: 'hcjmartin/gamma-repo', skill: 'gamma' }],
      wouldVerify: { authorLock: 'https://skill-set.md/bare.skill-set.lock.json' },
      verification: { authorLock: 'https://skill-set.md/bare.skill-set.lock.json', plan: 'sidecar' },
      trust: { state: 'allowlisted', host: 'skill-set.md' },
    })
  })

  it('a local path is trust "local", with plan "none" or "hash" when no author lock location exists', async () => {
    // No .skill-set.json suffix, so there is no sibling lock location to derive.
    const path = localManifest('manifest.json', minimal)
    const none = await dryRun(path, undefined)
    expect(none.code).toBe(0)
    expect(none.fetched).toEqual([])
    expect(none.envelope.data.trust).toEqual({ state: 'local' })
    expect(none.envelope.data.verification).toEqual({ plan: 'none' })
    expect('wouldVerify' in none.envelope.data).toBe(false)

    const pinned = await dryRun(path, undefined, ['--hash', `sha256:${HASH}`])
    expect(pinned.envelope.data.verification).toEqual({ hash: HASH, plan: 'hash' })
    expect(pinned.envelope.data.wouldVerify).toEqual({ hash: HASH })

    const sibling = localManifest('bare.skill-set.json', minimal)
    const local = await dryRun(sibling, undefined)
    expect(local.envelope.data.trust).toEqual({ state: 'local' })
    expect(local.envelope.data.verification).toEqual({
      authorLock: `${sibling.slice(0, -'.skill-set.json'.length)}.skill-set.lock.json`,
      plan: 'sidecar',
    })
  })

  it('reports an unrecognised host accepted with --yes as "confirmed"', async () => {
    const url = 'https://unknown-origin.invalid/bare.skill-set.json'
    const { code, envelope, fetched } = await dryRun(url, minimal, ['--yes'])
    expect(code).toBe(0)
    expect(fetched).toEqual([url])
    expect(envelope.data.trust).toEqual({ state: 'confirmed', host: 'unknown-origin.invalid' })
  })

  it('names the owner of a GitHub-hosted manifest', async () => {
    const url = 'https://raw.githubusercontent.com/hcjmartin/sets/main/bare.skill-set.json'
    const { code, envelope } = await dryRun(url, minimal, ['--yes'])
    expect(code).toBe(0)
    expect(envelope.data.trust).toEqual({ state: 'confirmed', host: 'raw.githubusercontent.com', owner: 'hcjmartin' })
  })

  it('still refuses an unrecognised host without --yes before fetching, naming the host and the trust command', async () => {
    const { code, envelope, fetched } = await dryRun('https://unknown-origin.invalid/bare.skill-set.json', minimal)
    expect(code).toBe(2)
    expect(fetched).toEqual([])
    expect(envelope.ok).toBe(false)
    expect(envelope.error).toMatchObject({
      code: 'ERR_SKILLSET_CONFIRM_REQUIRED',
      hint: expect.stringContaining('skill-set trust unknown-origin.invalid') as string,
      data: { host: 'unknown-origin.invalid', question: expect.stringContaining('unknown-origin.invalid') as string },
    })
  })

  it('a human dry run on an unrecognised host prompts before fetching; "no" aborts with nothing fetched', async () => {
    const cwd = project()
    const fetched: string[] = []
    const fetcher: RunOverrides['fetcher'] = async (url: string) => {
      fetched.push(url)
      return { ok: true as const, data: JSON.stringify(minimal) }
    }
    const url = 'https://unknown-origin.invalid/bare.skill-set.json'
    const declined = await cli(cwd, fakeSkills(cwd), ['add', url, '--dry-run'], { fetcher, confirmAnswers: [false] })
    expect(declined.code).toBe(0)
    expect(declined.out).toContain('Aborted — nothing fetched.')
    expect(fetched).toEqual([])

    const accepted = await cli(cwd, fakeSkills(cwd), ['add', url, '--dry-run'], { fetcher, confirmAnswers: [true] })
    expect(accepted.code).toBe(0)
    expect(fetched).toEqual([url])
    expect(accepted.out).toContain('dry run — no files changed')
    expect(existsSync(join(cwd, SETS_DIR))).toBe(false)
  })

  it('the real add still refuses an unrecognised host under --json before fetching, naming the host', async () => {
    const cwd = project()
    const fetched: string[] = []
    const fetcher: RunOverrides['fetcher'] = async (url: string) => {
      fetched.push(url)
      return { ok: true as const, data: JSON.stringify(minimal) }
    }
    const { code, out } = await cli(cwd, fakeSkills(cwd), ['add', 'https://unknown-origin.invalid/bare.skill-set.json', '--json'], { fetcher })
    const envelope = JSON.parse(out) as { ok: boolean; error: { code: string; hint: string; data: unknown } }
    expect(code).toBe(2)
    expect(fetched).toEqual([])
    expect(envelope.ok).toBe(false)
    expect(envelope.error).toMatchObject({
      code: 'ERR_SKILLSET_CONFIRM_REQUIRED',
      data: { host: 'unknown-origin.invalid', question: expect.stringContaining('unknown-origin.invalid') as string },
    })
    expect(envelope.error.hint).toContain('skill-set trust unknown-origin.invalid')
    expect(existsSync(join(cwd, SETS_DIR))).toBe(false)
  })

  it('human dry run says when nothing would be verified', async () => {
    const cwd = project()
    const { code, out } = await cli(cwd, fakeSkills(cwd), ['add', localManifest('manifest.json', minimal), '--dry-run'])
    expect(code).toBe(0)
    expect(out).toContain('would verify: nothing — no pinned hash, no author lock location')
  })
})

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { parseSkillsLock } from '../src/lock.ts'
import { ErrorCodes } from '../src/errors.ts'
import {
  buildAddInvocation,
  buildRemoveInvocation,
  buildUpdateInvocation,
  resolveMember,
  runUpstream,
  SKILLS_DIR,
  skillsUpstream,
  type SkillsInvocation,
} from '../src/resolver.ts'
import { runCommand } from '../src/spawn.ts'
import { run } from '../src/run.ts'
import { setPaths } from '../src/project.ts'

// The drift guard: spawns the real pinned `npx skills`, so gated out of the hermetic suite.
// Uses local sources: no GitHub access, and a disk install's v1 hash is reproducible locally.
const RUN = process.env.RUN_COMPAT === '1'
const TIMEOUT = 300_000

function skillMd(name: string): string {
  return `---
name: ${name}
description: Fixture skill for the skill-set compatibility test.
---

# ${name}

Instructions body for the compatibility fixture.
`
}

const dirs: string[] = []
afterAll(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})

/** A tmp root with local source skills and an empty project (a package.json keeps installs project-scoped). */
function fixture(...skills: string[]): { root: string; cwd: string; source: (name: string) => string } {
  const root = mkdtempSync(join(tmpdir(), 'skill-set-compat-'))
  dirs.push(root)
  for (const name of skills) {
    const dir = join(root, 'src', name)
    mkdirSync(join(dir, 'scripts'), { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), skillMd(name))
    writeFileSync(join(dir, 'scripts', 'helper.sh'), '#!/bin/sh\necho probe\n')
  }
  const cwd = join(root, 'proj')
  mkdirSync(cwd)
  writeFileSync(join(cwd, 'package.json'), '{ "name": "compat-fixture", "private": true }\n')
  return { root, cwd, source: (name) => join(root, 'src', name) }
}

const lockText = (cwd: string): string => readFileSync(join(cwd, 'skills-lock.json'), 'utf8')

function readLock(cwd: string) {
  const lock = parseSkillsLock(lockText(cwd))
  expect(lock.ok, lock.ok ? '' : lock.error.message).toBe(true)
  if (!lock.ok) throw lock.error
  return lock.data
}

describe.runIf(RUN)('upstream compatibility (RUN_COMPAT=1)', () => {
  it(`runs the pinned skills@${skillsUpstream.pin}`, () => {
    expect(skillsUpstream.pin).toBe('1.11.0')
  })

  it(
    'a fresh project: upstream writes a version 2 lock that skill-set reads, and reinstalls resolve',
    async () => {
      const { cwd, source } = fixture('probe-skill')
      const result = await resolveMember(source('probe-skill'), { cwd })
      expect(result.ok, result.ok ? '' : result.error.message).toBe(true)
      if (!result.ok) return
      expect(result.data).toMatchObject({ skill: 'probe-skill', lockKey: 'probe-skill', sourceType: 'local' })

      const lock = readLock(cwd)
      expect(lock.version).toBe(2)
      expect(lock.skills['probe-skill']!.computedHash).toMatch(/^[a-f0-9]{64}$/)

      // Reinstalling the same unnamed locator still identifies the skill from the JSON result.
      const again = await resolveMember(source('probe-skill'), { cwd })
      expect(again.ok, again.ok ? '' : again.error.message).toBe(true)
    },
    TIMEOUT,
  )

  it(
    'a version 2 lock written by the latest upstream: a second member installs into it',
    async () => {
      const { cwd, source } = fixture('first-skill', 'second-skill')
      expect((await resolveMember(source('first-skill'), { cwd })).ok).toBe(true)
      const first = readLock(cwd).skills['first-skill']

      const result = await resolveMember(source('second-skill'), { cwd })
      expect(result.ok, result.ok ? '' : result.error.message).toBe(true)
      const lock = readLock(cwd)
      expect(lock.version).toBe(2)
      expect(lock.skills['first-skill']).toEqual(first)
      expect(lock.skills['second-skill']).toBeDefined()
    },
    TIMEOUT,
  )

  it(
    'a version 1 lock migrates to version 2 through install and remove, and no entry is lost',
    async () => {
      const { cwd, source } = fixture('probe-skill')
      // What skills@1.7.0 recorded for a GitHub blob install: a hash no local bytes reproduce.
      const keepMe = { source: 'someone/else', sourceType: 'github', computedHash: '9'.repeat(64), ref: 'main' }
      mkdirSync(join(cwd, SKILLS_DIR, 'keep-me'), { recursive: true })
      writeFileSync(join(cwd, SKILLS_DIR, 'keep-me', 'SKILL.md'), skillMd('keep-me'))
      writeFileSync(join(cwd, 'skills-lock.json'), `${JSON.stringify({ version: 1, skills: { 'keep-me': keepMe } }, null, 2)}\n`)

      const result = await resolveMember(source('probe-skill'), { cwd })
      expect(result.ok, result.ok ? '' : result.error.message).toBe(true)
      let lock = readLock(cwd)
      expect(lock.version).toBe(2)
      expect(lock.skills['keep-me']).toEqual({ ...keepMe, computedHash: '' })
      expect(Object.keys(lock.skills).sort()).toEqual(['keep-me', 'probe-skill'])
      expect(lock.skills['probe-skill']!.computedHash).toMatch(/^[a-f0-9]{64}$/)

      const removed = await runUpstream(buildRemoveInvocation(['probe-skill']), { cwd, capture: true })
      expect(removed.ok && removed.data.exitCode, removed.ok ? removed.data.stderr : removed.error.message).toBe(0)
      lock = readLock(cwd)
      expect(lock.version).toBe(2)
      expect(lock.skills).toEqual({ 'keep-me': { ...keepMe, computedHash: '' } })
      expect(existsSync(join(cwd, SKILLS_DIR, 'probe-skill'))).toBe(false)
    },
    TIMEOUT,
  )

  it(
    'set-lock hashes from a real skills@1.7.0 install remain valid after upstream migration',
    async () => {
      const { cwd, source } = fixture('legacy-skill', 'new-skill')
      const seeded = await runCommand('npx', ['-y', 'skills@1.7.0', 'add', source('legacy-skill'), '--yes'], {
        cwd, env: { DISABLE_TELEMETRY: '1' }, capture: true,
      })
      expect(seeded.ok && seeded.data.exitCode, seeded.ok ? seeded.data.stderr : seeded.error.message).toBe(0)
      expect(readLock(cwd).version).toBe(1)
      const execute = async (...args: string[]): Promise<void> => {
        let output = ''
        const writer = { write: (text: string) => { output += text } }
        expect(await run(args, { cwd, interactive: false, ci: false, stdout: writer, stderr: writer }), output).toBe(0)
      }
      await execute('init', 'legacy', `${source('legacy-skill')}@legacy-skill`)
      await execute('lock', 'legacy')
      await execute('verify', 'legacy', '--frozen')
      const recorded = readFileSync(setPaths(cwd, 'legacy').lock, 'utf8')

      const migrated = await resolveMember(source('new-skill'), { cwd })
      expect(migrated.ok, migrated.ok ? '' : migrated.error.message).toBe(true)
      expect(readLock(cwd).version).toBe(2)
      expect(Object.keys(readLock(cwd).skills).sort()).toEqual(['legacy-skill', 'new-skill'])
      await execute('verify', 'legacy', '--frozen')
      await execute('lock', 'legacy')
      expect(readFileSync(setPaths(cwd, 'legacy').lock, 'utf8')).toBe(recorded)
      await execute('install', 'legacy')
      await execute('verify', 'legacy', '--frozen')
    },
    TIMEOUT,
  )

  it(
    'a newer (version 3) lock: skill-set stops without spawning, and the pinned upstream refuses it too',
    async () => {
      const { cwd, source } = fixture('probe-skill')
      const original = `${JSON.stringify({ version: 3, skills: { other: { source: 'a/b', sourceType: 'github', computedHash: 'x' } } }, null, 2)}\n`
      writeFileSync(join(cwd, 'skills-lock.json'), original)
      const invocations: SkillsInvocation[] = []

      const result = await resolveMember(source('probe-skill'), { cwd, onInvocation: (i) => invocations.push(i) })
      expect(result).toMatchObject({ ok: false, error: { code: ErrorCodes.LOCK_VERSION, data: { found: 3 } } })
      expect(invocations).toEqual([])

      const { command, args, env } = buildAddInvocation(source('probe-skill'))
      const direct = await runCommand(command, args, { cwd, env, capture: true })
      expect(direct.ok && direct.data.exitCode).not.toBe(0)
      expect(lockText(cwd)).toBe(original)
    },
    TIMEOUT,
  )

  it(
    'SKI-113 re-check: the pinned upstream still refuses --json for a well-known source',
    async () => {
      const { cwd } = fixture()
      const { command, prefix } = skillsUpstream.command()
      const run = await runCommand(command, [...prefix, 'add', 'https://example.com', '--yes', '--json'], {
        cwd,
        env: { DISABLE_TELEMETRY: '1' },
        capture: true,
      })
      expect(run.ok).toBe(true)
      if (!run.ok) return
      expect(run.data.exitCode).toBe(1)
      expect(run.data.stderr).toContain('--json is not yet supported for well-known skill sources')
    },
    TIMEOUT,
  )
})

/**
 * Runs `body` as a user whose HOME holds the given skills config. The npm cache stays the real one,
 * so npx does not fetch the pinned CLI again.
 */
async function withUserConfig(yaml: string, body: (home: string, configPath: string) => Promise<void>): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), 'skill-set-compat-home-'))
  dirs.push(home)
  const configPath = join(home, '.config', 'skills', 'config.yaml')
  mkdirSync(join(home, '.config', 'skills'), { recursive: true })
  writeFileSync(configPath, yaml)
  const keys = ['HOME', 'XDG_CONFIG_HOME', 'SKILLS_NO_CONFIG', 'SKILLS_CONFIG', 'npm_config_cache'] as const
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]))
  process.env.npm_config_cache ??= join(homedir(), '.npm')
  process.env.HOME = home
  delete process.env.XDG_CONFIG_HOME
  delete process.env.SKILLS_NO_CONFIG
  delete process.env.SKILLS_CONFIG
  try {
    await body(home, configPath)
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
  }
}

describe.runIf(RUN)("upstream compatibility with the user's skills config (RUN_COMPAT=1)", () => {
  it(
    'scope: global: add, update and remove stay in the project and the project lock records the skill',
    async () => {
      await withUserConfig('scope: global\n', async (home, configPath) => {
        const before = readFileSync(configPath)
        const { cwd, source } = fixture('probe-skill')

        const result = await resolveMember(source('probe-skill'), { cwd })
        expect(result.ok, result.ok ? '' : result.error.message).toBe(true)
        expect(readLock(cwd).skills['probe-skill']).toBeDefined()
        expect(existsSync(join(cwd, SKILLS_DIR, 'probe-skill', 'SKILL.md'))).toBe(true)

        const updated = await runUpstream(buildUpdateInvocation(['probe-skill']), { cwd, capture: true })
        expect(updated.ok && updated.data.exitCode, updated.ok ? updated.data.stderr : updated.error.message).toBe(0)
        expect(readLock(cwd).skills['probe-skill']).toBeDefined()

        const removed = await runUpstream(buildRemoveInvocation(['probe-skill']), { cwd, capture: true })
        expect(removed.ok && removed.data.exitCode, removed.ok ? removed.data.stderr : removed.error.message).toBe(0)
        expect(readLock(cwd).skills['probe-skill']).toBeUndefined()
        expect(existsSync(join(cwd, SKILLS_DIR, 'probe-skill'))).toBe(false)

        expect(existsSync(join(home, '.agents', 'skills'))).toBe(false)
        expect(readFileSync(configPath)).toEqual(before)
      })
    },
    TIMEOUT,
  )

  it(
    'lockfile: false: the install is refused with a clear message and nothing is installed',
    async () => {
      await withUserConfig('lockfile: false\n', async (home, configPath) => {
        const before = readFileSync(configPath)
        const { cwd, source } = fixture('probe-skill')

        const result = await resolveMember(source('probe-skill'), { cwd })
        expect(result.ok).toBe(false)
        if (result.ok) return
        expect(result.error.code).toBe(ErrorCodes.LOCKFILE_OFF)
        expect(result.error.message).toContain('turns the lockfile off')
        expect(existsSync(join(cwd, SKILLS_DIR))).toBe(false)
        expect(existsSync(join(cwd, 'skills-lock.json'))).toBe(false)
        expect(existsSync(join(home, '.agents'))).toBe(false)
        expect(readFileSync(configPath)).toEqual(before)
      })
    },
    TIMEOUT,
  )
})

describe.runIf(!RUN)('upstream compatibility (skipped)', () => {
  it.skip('set RUN_COMPAT=1 to run the live upstream fixture', () => {})
})

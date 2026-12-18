import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ErrorCodes } from '../src/errors.ts'
import { SETS_DIR } from '../src/project.ts'
import { buildRemoveInvocation, runUpstream, SKILLS_DIR, type CommandRunner, type SkillsInvocation } from '../src/resolver.ts'
import { run, type RunOverrides } from '../src/run.ts'
import { removeStagingProject, stageManifestMembers } from '../src/staging.ts'
import type { Writer } from '../src/ui.ts'
import { lockfileOffSource, upstreamConfigFiles } from '../src/upstream-config.ts'

const dirs: string[] = []
afterAll(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function tmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

// The suite runs with SKILLS_NO_CONFIG=1; these tests opt back in with their own config home.
const saved = { noConfig: process.env.SKILLS_NO_CONFIG, xdg: process.env.XDG_CONFIG_HOME, config: process.env.SKILLS_CONFIG }
let configHome: string
beforeEach(() => {
  configHome = tmp('skill-set-userconfig-')
  delete process.env.SKILLS_NO_CONFIG
  delete process.env.SKILLS_CONFIG
  process.env.XDG_CONFIG_HOME = configHome
})
afterEach(() => {
  for (const [key, value] of [['SKILLS_NO_CONFIG', saved.noConfig], ['XDG_CONFIG_HOME', saved.xdg], ['SKILLS_CONFIG', saved.config]] as const) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

function writeGlobalConfig(yaml: string): string {
  const path = join(configHome, 'skills', 'config.yaml')
  mkdirSync(join(configHome, 'skills'), { recursive: true })
  writeFileSync(path, yaml)
  return path
}

/** A pinned-upstream stand-in: `config get lockfile` answers from `lockfile`; add and remove act on the project. */
function upstream(lockfile: { value: boolean; source: string }) {
  const calls: string[][] = []
  const runner: CommandRunner = async (_command, args, opts) => {
    calls.push([...args])
    const cwd = opts!.cwd!
    const verb = args[2]
    const lockPath = join(cwd, 'skills-lock.json')
    const lock = existsSync(lockPath)
      ? (JSON.parse(readFileSync(lockPath, 'utf8')) as { version: number; skills: Record<string, unknown> })
      : { version: 2, skills: {} as Record<string, unknown> }
    if (verb === 'config') {
      return { ok: true, data: { exitCode: 0, stdout: `${JSON.stringify({ key: 'lockfile', ...lockfile })}\n`, stderr: '' } }
    }
    if (verb === 'add') {
      const skill = args[args.indexOf('--skill') + 1]!
      const folder = join(cwd, SKILLS_DIR, skill)
      mkdirSync(folder, { recursive: true })
      writeFileSync(join(folder, 'SKILL.md'), `---\nname: ${skill}\ndescription: "Does ${skill} things."\n---\n\nBody.\n`)
      lock.skills[skill] = { source: args[3], sourceType: 'github', computedHash: 'f'.repeat(64) }
      writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`)
      return { ok: true, data: { exitCode: 0, stdout: JSON.stringify([{ name: skill, status: 'installed', security: null }]), stderr: '' } }
    }
    if (verb === 'remove') {
      for (const skill of args.slice(3).filter((a) => !a.startsWith('-'))) {
        rmSync(join(cwd, SKILLS_DIR, skill), { recursive: true, force: true })
        delete lock.skills[skill]
      }
      writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`)
      return { ok: true, data: { exitCode: 0, stdout: '', stderr: '' } }
    }
    return { ok: true, data: { exitCode: 1, stdout: '', stderr: `unexpected ${verb}` } }
  }
  return { runner, calls, verbs: () => calls.map((c) => c[2]) }
}

/** Reads `lockfile:` from the YAML file at path, when it sets one. */
function lockfileIn(path: string): boolean | undefined {
  if (!existsSync(path)) return undefined
  const match = /^lockfile:\s*(true|false)\s*$/m.exec(readFileSync(path, 'utf8'))
  return match === null ? undefined : match[1] === 'true'
}

/** Like upstream, the project config overrides the global one, and --no-config reads neither. */
function upstreamFromFiles() {
  const answer = (cwd: string, args: readonly string[]): { value: boolean; source: string } => {
    if (args.includes('--no-config')) return { value: true, source: 'default' }
    for (const name of ['skills.config.yaml', 'skills.config.yml']) {
      const value = lockfileIn(join(cwd, name))
      if (value !== undefined) return { value, source: 'local' }
    }
    const value = lockfileIn(join(configHome, 'skills', 'config.yaml'))
    return value === undefined ? { value: true, source: 'default' } : { value, source: 'global' }
  }
  const calls: Array<{ args: string[]; cwd: string }> = []
  const runner: CommandRunner = async (command, args, opts) => {
    const cwd = opts!.cwd!
    calls.push({ args: [...args], cwd })
    if (args[2] === 'config') {
      return { ok: true, data: { exitCode: 0, stdout: `${JSON.stringify({ key: 'lockfile', ...answer(cwd, args) })}\n`, stderr: '' } }
    }
    if (args[2] === 'add' && !answer(cwd, args).value) {
      return { ok: true, data: { exitCode: 0, stdout: '[]', stderr: '' } }
    }
    return upstream({ value: true, source: 'default' }).runner(command, args, opts)
  }
  return { runner, calls, verbs: () => calls.map((c) => c.args[2]) }
}

async function cli(
  cwd: string,
  runner: CommandRunner,
  argv: string[],
  fetcher?: RunOverrides['fetcher'],
): Promise<{ code: number; out: string; err: string }> {
  let out = ''
  let err = ''
  const stdout: Writer = { write: (s: string) => (out += s) }
  const stderr: Writer = { write: (s: string) => (err += s) }
  const code = await run(argv, { cwd, runner, interactive: false, ci: false, stdout, stderr, fetcher })
  return { code, out, err }
}

describe('a user skills config with lockfile: false', () => {
  it('install stops with a clear message before installing anything, and leaves the config alone', async () => {
    const configPath = writeGlobalConfig('lockfile: false\n')
    const before = readFileSync(configPath)
    const cwd = tmp('skill-set-lockoff-')
    const up = upstream({ value: false, source: 'global' })
    await cli(cwd, up.runner, ['init', 'kit', 'hcjmartin/alpha-repo@alpha', 'hcjmartin/beta-repo@beta'])

    const { code, out } = await cli(cwd, up.runner, ['install', 'kit', '--json'])

    expect(code).not.toBe(0)
    const envelope = JSON.parse(out) as { ok: boolean; error: { code: string; message: string; hint: string; data: unknown } }
    expect(envelope.error.code).toBe(ErrorCodes.LOCKFILE_OFF)
    expect(envelope.error.message).toContain('turns the lockfile off')
    expect(envelope.error.message).toContain(configPath)
    expect(envelope.error.message).not.toContain('did not record')
    expect(envelope.error.hint).toContain('lockfile: false')
    expect(envelope.error.hint).toContain('SKILLS_NO_CONFIG=1')
    expect(envelope.error.data).toMatchObject({ source: 'global', path: configPath })
    expect(up.verbs()).not.toContain('add')
    expect(existsSync(join(cwd, SKILLS_DIR, 'alpha'))).toBe(false)
    expect(existsSync(join(cwd, 'skills-lock.json'))).toBe(false)
    expect(readFileSync(configPath)).toEqual(before)
  })

  it('remove refuses before running anything: no "running:" line, the set and its skills stay', async () => {
    const cwd = tmp('skill-set-lockoff-rm-')
    const on = upstream({ value: true, source: 'default' })
    await cli(cwd, on.runner, ['init', 'kit', 'hcjmartin/alpha-repo@alpha'])
    expect((await cli(cwd, on.runner, ['install', 'kit'])).code).toBe(0)
    const lockBefore = readFileSync(join(cwd, 'skills-lock.json'), 'utf8')

    const configPath = writeGlobalConfig('lockfile: false\n')
    const off = upstream({ value: false, source: 'global' })
    const { code, out, err } = await cli(cwd, off.runner, ['remove', 'kit', '--yes'])

    expect(code).not.toBe(0)
    expect(err).toContain('turns the lockfile off')
    expect(err).toContain('Stopped before changing any skills. The set "kit" was not removed')
    expect(out).not.toContain('running:')
    expect(off.verbs()).toEqual(['config'])
    expect(existsSync(join(cwd, SETS_DIR, 'kit'))).toBe(true)
    expect(existsSync(join(cwd, SKILLS_DIR, 'alpha'))).toBe(true)
    expect(readFileSync(join(cwd, 'skills-lock.json'), 'utf8')).toBe(lockBefore)
    expect(readFileSync(configPath, 'utf8')).toBe('lockfile: false\n')
  })

  it('add stops before writing the set, so no set is left without its skills', async () => {
    writeGlobalConfig('lockfile: false\n')
    const cwd = tmp('skill-set-lockoff-add-')
    const up = upstream({ value: false, source: 'global' })
    const url = 'https://skill-set.md/kit.skill-set.json'
    const manifest = `${JSON.stringify({ name: 'kit', version: '1.0.0', description: 'A set.', skills: ['hcjmartin/alpha-repo@alpha'] }, null, 2)}\n`
    const fetcher: RunOverrides['fetcher'] = async (requested) =>
      requested === url ? { ok: true as const, data: manifest } : { ok: false as const, error: new Error('unexpected url') as never }

    const { code, err } = await cli(cwd, up.runner, ['add', url, '--yes'], fetcher)

    expect(code).not.toBe(0)
    expect(err).toContain('turns the lockfile off')
    expect(up.verbs()).toEqual(['config'])
    expect(existsSync(join(cwd, SETS_DIR, 'kit'))).toBe(false)
    expect(existsSync(join(cwd, SKILLS_DIR, 'alpha'))).toBe(false)
  })

  it('names the project config when that is where the lockfile is turned off', async () => {
    const cwd = tmp('skill-set-lockoff-local-')
    writeFileSync(join(cwd, 'skills.config.yml'), 'lockfile: false\n')
    const up = upstream({ value: false, source: 'local' })
    await cli(cwd, up.runner, ['init', 'kit', 'hcjmartin/alpha-repo@alpha'])

    const { code, err } = await cli(cwd, up.runner, ['install', 'kit'])

    expect(code).not.toBe(0)
    expect(err).toContain(join(cwd, 'skills.config.yml'))
  })
})

describe('the lockfile check', () => {
  it('asks upstream once per install when a config file exists and the lockfile is on', async () => {
    writeGlobalConfig('scope: global\n')
    const cwd = tmp('skill-set-lockon-')
    const up = upstream({ value: true, source: 'default' })
    await cli(cwd, up.runner, ['init', 'kit', 'hcjmartin/alpha-repo@alpha', 'hcjmartin/beta-repo@beta'])

    const { code, err } = await cli(cwd, up.runner, ['install', 'kit'])

    expect(code, err).toBe(0)
    expect(up.verbs()).toEqual(['config', 'add', 'add'])
    expect(up.calls.filter((c) => c[2] === 'add').every((c) => c.includes('-p') && !c.includes('--global'))).toBe(true)
  })

  it('does not spawn anything extra when no skills config file exists', async () => {
    const cwd = tmp('skill-set-noconfig-')
    const up = upstream({ value: false, source: 'global' })
    await cli(cwd, up.runner, ['init', 'kit', 'hcjmartin/alpha-repo@alpha'])

    const { code, err } = await cli(cwd, up.runner, ['install', 'kit'])

    expect(code, err).toBe(0)
    expect(up.verbs()).toEqual(['add'])
  })

  it('lets the command run when upstream cannot answer, so upstream reports its own config error', async () => {
    writeGlobalConfig('lockfile: [not, a, boolean]\n')
    const cwd = tmp('skill-set-badconfig-')
    const calls: string[][] = []
    const runner: CommandRunner = async (_c, args) => {
      calls.push([...args])
      return { ok: true, data: { exitCode: 1, stdout: '', stderr: 'invalid config' } }
    }
    const result = await runUpstream({ command: 'npx', args: ['-y', 'skills@1.11.0', 'remove', 'x', '-p', '--yes'], env: {} }, { cwd, runner, capture: true })
    expect(result.ok).toBe(true)
    expect(calls.map((c) => c[2])).toEqual(['config', 'remove'])
  })

  it('skips the check for --list probes and for a --no-lockfile add', async () => {
    writeGlobalConfig('lockfile: false\n')
    const cwd = tmp('skill-set-skipcheck-')
    const up = upstream({ value: false, source: 'global' })
    const inv = (args: string[]): SkillsInvocation => ({ command: 'npx', args: ['-y', 'skills@1.11.0', ...args], env: {} })
    await runUpstream(inv(['add', 'owner/repo', '--list']), { cwd, runner: up.runner, capture: true })
    await runUpstream(inv(['add', 'owner/repo', '--skill', 'x', '--yes', '--json', '-p', '--no-lockfile']), { cwd, runner: up.runner, capture: true })
    expect(up.verbs()).toEqual(['add', 'add'])
  })
})

describe('a project config that turns the lockfile back on', () => {
  const manifest = { name: 'kit', version: '1.0.0', description: 'A set.', skills: ['hcjmartin/alpha-repo@alpha'] }

  it('checks the lock again after the config query before running remove', async () => {
    const cwd = tmp('skill-set-config-race-')
    writeFileSync(join(cwd, 'skills.config.yaml'), 'lockfile: true\n')
    const up = upstream({ value: true, source: 'local' })
    const runner: CommandRunner = async (command, args, opts) => {
      const answer = await up.runner(command, args, opts)
      writeFileSync(join(cwd, 'skills-lock.json'), '{"version":3,"skills":{}}')
      return answer
    }
    const result = await runUpstream(buildRemoveInvocation(['alpha']), { cwd, runner, capture: true })
    expect(result).toMatchObject({ ok: false, error: { code: ErrorCodes.LOCK_VERSION, data: { found: 3, supported: [1, 2] } } })
    expect(up.verbs()).toEqual(['config'])
  })

  it.each(['flag', 'environment', 'explicit file', 'preferred extension'])('ignores unused config during staging (%s)', async (mode) => {
    const cwd = tmp('skill-set-config-selection-')
    // A directory reliably fails copyFileSync even when the tests run as root.
    mkdirSync(join(cwd, 'skills.config.yml'))
    const target = join(cwd, 'settings.yaml')
    writeFileSync(target, 'lockfile: true\n')
    if (mode === 'preferred extension') symlinkSync(target, join(cwd, 'skills.config.yaml'))
    if (mode === 'environment') process.env.SKILLS_NO_CONFIG = '1'
    if (mode === 'explicit file') process.env.SKILLS_CONFIG = target
    const extraArgs = mode === 'flag' ? ['--no-config'] : []
    const up = upstreamFromFiles()
    const staged = await stageManifestMembers(manifest, { cwd, runner: up.runner, extraArgs, label: 'share' })
    expect(staged.ok).toBe(true)
    if (!staged.ok) return
    try {
      expect(existsSync(join(staged.data.staging, 'skills.config.yml'))).toBe(false)
      if (mode === 'preferred extension') {
        const copy = join(staged.data.staging, 'skills.config.yaml')
        expect(readFileSync(copy, 'utf8')).toBe('lockfile: true\n')
        writeFileSync(copy, 'lockfile: false\n')
        expect(readFileSync(target, 'utf8')).toBe('lockfile: true\n')
      }
    } finally {
      removeStagingProject(cwd, staged.data.staging)
    }
  })

  it('resolves an explicit relative config from the original project for both staged commands', async () => {
    const cwd = tmp('skill-set-relative-config-')
    process.env.SKILLS_CONFIG = 'settings.yaml'
    const target = join(cwd, 'settings.yaml')
    writeFileSync(target, 'lockfile: true\n')
    const up = upstream({ value: true, source: 'file' })
    const paths: Array<string | undefined> = []
    const runner: CommandRunner = async (command, args, opts) => {
      paths.push(opts?.env?.SKILLS_CONFIG)
      return up.runner(command, args, opts)
    }
    const staged = await stageManifestMembers(manifest, { cwd, runner, label: 'share' })
    if (staged.ok) removeStagingProject(cwd, staged.data.staging)
    expect(staged.ok).toBe(true)
    expect(up.verbs()).toEqual(['config', 'add'])
    expect(paths).toEqual([target, target])
  })

  it.each(['skills.config.yaml', 'skills.config.yml'])('staging reads the project %s over a global lockfile: false', async (name) => {
    const globalPath = writeGlobalConfig('lockfile: false\n')
    const cwd = tmp('skill-set-stage-local-')
    writeFileSync(join(cwd, name), 'lockfile: true\n')
    const up = upstreamFromFiles()

    const staged = await stageManifestMembers(manifest, { cwd, runner: up.runner, label: 'share "kit"' })

    expect(staged.ok, staged.ok ? '' : staged.error.message).toBe(true)
    if (!staged.ok) return
    expect(Object.keys(staged.data.lock.skills)).toEqual(['hcjmartin/alpha-repo@alpha'])
    expect(up.calls.every((c) => c.cwd === staged.data.staging)).toBe(true)
    expect(readFileSync(join(staged.data.staging, name), 'utf8')).toBe('lockfile: true\n')
    removeStagingProject(cwd, staged.data.staging)
    expect(readFileSync(join(cwd, name), 'utf8')).toBe('lockfile: true\n')
    expect(readFileSync(globalPath, 'utf8')).toBe('lockfile: false\n')
  })

  it('staging still refuses, naming the global file, when the project has no config', async () => {
    const globalPath = writeGlobalConfig('lockfile: false\n')
    const cwd = tmp('skill-set-stage-global-')
    const up = upstreamFromFiles()

    const staged = await stageManifestMembers(manifest, { cwd, runner: up.runner, label: 'share "kit"' })

    expect(staged.ok).toBe(false)
    if (staged.ok) return
    expect(staged.error.code).toBe(ErrorCodes.LOCKFILE_OFF)
    expect(staged.error.message).toContain(globalPath)
    expect(up.verbs()).toEqual(['config'])
  })

  it('install and share both run under the project config', async () => {
    writeGlobalConfig('lockfile: false\n')
    const cwd = tmp('skill-set-local-on-')
    writeFileSync(join(cwd, 'skills.config.yaml'), 'lockfile: true\n')
    const up = upstreamFromFiles()
    await cli(cwd, up.runner, ['init', 'kit', 'hcjmartin/alpha-repo@alpha'])

    const install = await cli(cwd, up.runner, ['install', 'kit'])
    expect(install.code, install.err).toBe(0)
    const share = await cli(cwd, up.runner, ['share', 'kit', '--yes', '--json'])
    expect(share.code, share.err).toBe(0)
    expect(JSON.parse(share.out)).toMatchObject({ ok: true, data: { name: 'kit' } })
    expect(up.verbs().filter((v) => v === 'add')).toHaveLength(2)
  })
})

describe('passthrough flags that bypass the lockfile setting', () => {
  it.each([['--no-config'], ['--no-lockfile']])('install -- %s runs without refusing or asking upstream for the setting', async (flag) => {
    writeGlobalConfig('lockfile: false\n')
    const cwd = tmp('skill-set-passthrough-')
    const up = upstreamFromFiles()
    await cli(cwd, up.runner, ['init', 'kit', 'hcjmartin/alpha-repo@alpha'])

    const { err } = await cli(cwd, up.runner, ['install', 'kit', '--', flag])

    expect(err).not.toContain('turns the lockfile off')
    expect(up.verbs()).not.toContain('config')
    const adds = up.calls.filter((c) => c.args[2] === 'add')
    expect(adds.length).toBeGreaterThan(0)
    expect(adds.every((c) => c.args.includes(flag))).toBe(true)
  })

  it('remove -- --no-config is not refused by the check', async () => {
    writeGlobalConfig('lockfile: false\n')
    const cwd = tmp('skill-set-passthrough-rm-')
    const up = upstream({ value: false, source: 'global' })
    const result = await runUpstream(
      { command: 'npx', args: ['-y', 'skills@1.11.0', 'remove', 'x', '-p', '--yes'], env: {} },
      { cwd, runner: up.runner, capture: true, extraArgs: ['--no-config'] },
    )
    expect(result.ok).toBe(true)
    expect(up.verbs()).toEqual(['remove'])
  })

  it('without a bypass flag, a passthrough arg does not skip the check', async () => {
    writeGlobalConfig('lockfile: false\n')
    const cwd = tmp('skill-set-passthrough-other-')
    const up = upstream({ value: false, source: 'global' })
    const result = await runUpstream(
      { command: 'npx', args: ['-y', 'skills@1.11.0', 'remove', 'x', '-p', '--yes'], env: {} },
      { cwd, runner: up.runner, capture: true, extraArgs: ['--agent', 'claude-code'] },
    )
    expect(result.ok).toBe(false)
    expect(up.verbs()).toEqual(['config'])
  })
})

describe('upstreamConfigFiles', () => {
  it('finds the global config under XDG_CONFIG_HOME, .yml included, and the project config', () => {
    const cwd = tmp('skill-set-files-')
    mkdirSync(join(configHome, 'skills'), { recursive: true })
    writeFileSync(join(configHome, 'skills', 'config.yml'), 'scope: global\n')
    writeFileSync(join(cwd, 'skills.config.yaml'), 'lockfile: true\n')
    expect(upstreamConfigFiles(cwd)).toEqual({
      global: join(configHome, 'skills', 'config.yml'),
      local: join(cwd, 'skills.config.yaml'),
      file: undefined,
    })
  })

  it('honours SKILLS_CONFIG and SKILLS_NO_CONFIG as upstream does', () => {
    const cwd = tmp('skill-set-files-env-')
    expect(upstreamConfigFiles(cwd, { SKILLS_CONFIG: 'my.yaml' }).file).toBe(join(cwd, 'my.yaml'))
    writeGlobalConfig('lockfile: false\n')
    expect(upstreamConfigFiles(cwd, { SKILLS_NO_CONFIG: 'true', XDG_CONFIG_HOME: configHome })).toEqual({
      global: undefined,
      local: undefined,
      file: undefined,
    })
    expect(upstreamConfigFiles(cwd, { SKILLS_NO_CONFIG: '0', XDG_CONFIG_HOME: configHome }).global).toBeDefined()
  })

  it('reads the layer that turned the lockfile off from `config get --json`', () => {
    expect(lockfileOffSource('{"key":"lockfile","value":false,"source":"global"}\n')).toBe('global')
    expect(lockfileOffSource('{"key":"lockfile","value":true,"source":"default"}\n')).toBeUndefined()
    expect(lockfileOffSource('not json')).toBeUndefined()
  })
})

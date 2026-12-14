import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ErrorCodes } from '../src/errors.ts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildConfig } from '../src/config.ts'
import {
  buildAddInvocation,
  buildRemoveInvocation,
  buildListInvocation,
  parseLocator,
  reservedMembers,
  SKILLS_BIN_ENV,
  SKILLS_PIN,
  skillsUpstream,
  resolveMember,
  wellKnownLockSource,
} from '../src/resolver.ts'

// One row per source kind the upstream resolver accepts, plus grammar edges.
const TABLE: Array<{
  locator: string
  source: string
  skill?: string
  ref?: string
  command: string
}> = [
  {
    locator: 'hcjmartin/skills-repo@skill-creator',
    source: 'hcjmartin/skills-repo',
    skill: 'skill-creator',
    command: `npx -y skills@${SKILLS_PIN} add hcjmartin/skills-repo --skill skill-creator --yes --json -p`,
  },
  {
    locator: 'vercel-labs/agent-skills@web-design-guidelines#v2.1.0',
    source: 'vercel-labs/agent-skills',
    skill: 'web-design-guidelines',
    ref: 'v2.1.0',
    command: `npx -y skills@${SKILLS_PIN} add vercel-labs/agent-skills#v2.1.0 --skill web-design-guidelines --yes --json -p`,
  },
  {
    locator: 'https://github.com/hcjmartin/agent-skills@review-code#8f7e6d5',
    source: 'https://github.com/hcjmartin/agent-skills',
    skill: 'review-code',
    ref: '8f7e6d5',
    command: `npx -y skills@${SKILLS_PIN} add https://github.com/hcjmartin/agent-skills#8f7e6d5 --skill review-code --yes --json -p`,
  },
  {
    locator: 'https://flocker.md/skills@research-notes',
    source: 'https://flocker.md/skills',
    skill: 'research-notes',
    command: `npx -y skills@${SKILLS_PIN} add https://flocker.md/skills --skill research-notes --yes --json -p`,
  },
  {
    locator: 'git@github.com:hcjmartin/skills-repo@deploy-helper',
    source: 'git@github.com:hcjmartin/skills-repo',
    skill: 'deploy-helper',
    command: `npx -y skills@${SKILLS_PIN} add git@github.com:hcjmartin/skills-repo --skill deploy-helper --yes --json -p`,
  },
  {
    // The git@ user-info @ is not a skill separator: what follows is not a valid skill name.
    locator: 'git@github.com:hcjmartin/skills-repo',
    source: 'git@github.com:hcjmartin/skills-repo',
    command: `npx -y skills@${SKILLS_PIN} add git@github.com:hcjmartin/skills-repo --yes --json -p`,
  },
  {
    locator: './vendor/skills@my-skill',
    source: './vendor/skills',
    skill: 'my-skill',
    command: `npx -y skills@${SKILLS_PIN} add ./vendor/skills --skill my-skill --yes --json -p`,
  },
  {
    locator: 'owner/repo',
    source: 'owner/repo',
    command: `npx -y skills@${SKILLS_PIN} add owner/repo --yes --json -p`,
  },
  {
    // A trailing empty ref is meaningless and normalized away.
    locator: 'owner/repo#',
    source: 'owner/repo',
    command: `npx -y skills@${SKILLS_PIN} add owner/repo --yes --json -p`,
  },
  {
    // No path-like source before the @, so this is not a skill split.
    locator: 'git@server',
    source: 'git@server',
    command: `npx -y skills@${SKILLS_PIN} add git@server --yes --json -p`,
  },
]

describe('parseLocator', () => {
  it.each(TABLE)('$locator', (row) => {
    expect(parseLocator(row.locator)).toEqual({ source: row.source, skill: row.skill, ref: row.ref })
  })
})

const SHA40 = '0123456789abcdef0123456789abcdef01234567'
const NFC = 'café'
const NFD = 'café'
const NAME_TABLE: Array<{ locator: string; source: string; skill?: string; ref?: string; args: string[] }> = [
  { locator: 'owner/repo@My_Helper', source: 'owner/repo', skill: 'My_Helper', args: ['owner/repo', '--skill', 'My_Helper'] },
  { locator: 'owner/repo@dotted.name', source: 'owner/repo', skill: 'dotted.name', args: ['owner/repo', '--skill', 'dotted.name'] },
  { locator: 'owner/repo@my--skill', source: 'owner/repo', skill: 'my--skill', args: ['owner/repo', '--skill', 'my--skill'] },
  { locator: 'owner/repo@UPPER', source: 'owner/repo', skill: 'UPPER', args: ['owner/repo', '--skill', 'UPPER'] },
  { locator: 'owner/repo@技能', source: 'owner/repo', skill: '技能', args: ['owner/repo', '--skill', '技能'] },
  { locator: 'owner/repo@My Helper', source: 'owner/repo', skill: 'My Helper', args: ['owner/repo', '--skill', 'My Helper'] },
  { locator: `owner/repo@${NFC}`, source: 'owner/repo', skill: NFC, args: ['owner/repo', '--skill', NFC] },
  { locator: `owner/repo@${NFD}`, source: 'owner/repo', skill: NFD, args: ['owner/repo', '--skill', NFD] },
  { locator: 'owner/repo@My_Helper#v1.0.0', source: 'owner/repo', skill: 'My_Helper', ref: 'v1.0.0', args: ['owner/repo#v1.0.0', '--skill', 'My_Helper'] },
  // Version-like shorthand suffixes are refs.
  { locator: 'owner/repo@1.2', source: 'owner/repo', ref: '1.2', args: ['owner/repo#1.2'] },
  { locator: 'owner/repo@v2.0.1', source: 'owner/repo', ref: 'v2.0.1', args: ['owner/repo#v2.0.1'] },
  { locator: 'owner/repo@1.0.0-beta.1', source: 'owner/repo', ref: '1.0.0-beta.1', args: ['owner/repo#1.0.0-beta.1'] },
  { locator: `owner/repo@${SHA40}`, source: 'owner/repo', ref: SHA40, args: [`owner/repo#${SHA40}`] },
  // Upstream's isCommitSha needs all 40 characters: an abbreviated SHA is a skill name.
  { locator: 'owner/repo@abc1234', source: 'owner/repo', skill: 'abc1234', args: ['owner/repo', '--skill', 'abc1234'] },
  { locator: 'owner/repo@v2', source: 'owner/repo', skill: 'v2', args: ['owner/repo', '--skill', 'v2'] },
  // With a #ref, upstream reads the shorthand suffix as a skill even when version-like.
  { locator: 'owner/repo@1.2#main', source: 'owner/repo', skill: '1.2', ref: 'main', args: ['owner/repo#main', '--skill', '1.2'] },
  // A version-like suffix outside the shorthand is not split, as before.
  { locator: 'https://github.com/o/r@1.2', source: 'https://github.com/o/r@1.2', args: ['https://github.com/o/r@1.2'] },
  { locator: './vendor/skills@1.2', source: './vendor/skills@1.2', args: ['./vendor/skills@1.2'] },
  // `/` or `:` after the last @ defeats the split.
  { locator: 'owner/repo@feature/x', source: 'owner/repo@feature/x', args: ['owner/repo@feature/x'] },
  { locator: 'owner/repo@a:b', source: 'owner/repo@a:b', args: ['owner/repo@a:b'] },
  { locator: 'owner/repo@', source: 'owner/repo@', args: ['owner/repo@'] },
  // Other source forms take any name too.
  { locator: 'https://flocker.md/skills@My_Helper', source: 'https://flocker.md/skills', skill: 'My_Helper', args: ['https://flocker.md/skills', '--skill', 'My_Helper'] },
  { locator: 'git@github.com:o/r@My_Helper', source: 'git@github.com:o/r', skill: 'My_Helper', args: ['git@github.com:o/r', '--skill', 'My_Helper'] },
  { locator: './vendor/skills@My_Helper', source: './vendor/skills', skill: 'My_Helper', args: ['./vendor/skills', '--skill', 'My_Helper'] },
  { locator: '@scope/pkg', source: '@scope/pkg', args: ['@scope/pkg'] },
  { locator: '@scope/pkg@My_Helper', source: '@scope/pkg', skill: 'My_Helper', args: ['@scope/pkg', '--skill', 'My_Helper'] },
  { locator: './node_modules/@scope/pkg', source: './node_modules/@scope/pkg', args: ['./node_modules/@scope/pkg'] },
  // An @ in a URL authority is user-info unless a spec name follows.
  { locator: 'https://user@proseify.xyz', source: 'https://user@proseify.xyz', args: ['https://user@proseify.xyz'] },
  { locator: 'https://proseify.xyz@My_Helper', source: 'https://proseify.xyz@My_Helper', args: ['https://proseify.xyz@My_Helper'] },
]

describe('parseLocator: any upstream skill name (SKI-168)', () => {
  it.each(NAME_TABLE)('$locator', (row) => {
    expect(parseLocator(row.locator)).toEqual({ source: row.source, skill: row.skill, ref: row.ref })
  })

  it.each(NAME_TABLE)('buildAddInvocation $locator', (row) => {
    const args = buildAddInvocation(row.locator).args
    expect(args.slice(args.indexOf('add') + 1, args.indexOf('--yes'))).toEqual(row.args)
  })

  it('keeps NFC and NFD spellings distinct, byte for byte', () => {
    expect(parseLocator(`owner/repo@${NFC}`).skill).not.toBe(parseLocator(`owner/repo@${NFD}`).skill)
  })

  it('refuses any spelling that installs into the reserved folder', () => {
    const members = ['owner/repo@skill-sets', 'owner/repo@Skill-Sets', 'owner/repo@SKILL_SETS', 'owner/repo@skill.sets', 'owner/repo@-skill-sets-']
    expect(reservedMembers(members)).toEqual(['owner/repo@skill-sets', 'owner/repo@Skill-Sets', 'owner/repo@-skill-sets-'])
  })
})

describe('buildAddInvocation', () => {
  it.each(TABLE)('$locator', (row) => {
    const inv = buildAddInvocation(row.locator)
    expect([inv.command, ...inv.args].join(' ')).toBe(row.command)
  })

  it('telemetry suppression follows the build config flag', () => {
    expect(buildAddInvocation('owner/repo@x').env).toEqual(
      buildConfig.suppressUpstreamTelemetry ? { DISABLE_TELEMETRY: '1' } : {},
    )
  })

  it('appends --global when requested', () => {
    const inv = buildAddInvocation('owner/repo@x', { global: true })
    expect(inv.args[inv.args.length - 1]).toBe('--global')
    expect(inv.args).not.toContain('-p')
  })

  it.each(['owner/repo@x', 'owner/repo', './local/skills@x', 'https://proseify.xyz@x'])(
    '%s passes -p, so a scope: global skills config cannot move the install out of the project',
    (locator) => {
      const args = buildAddInvocation(locator).args
      expect(args.filter((a) => a === '-p')).toHaveLength(1)
      expect(args).not.toContain('--global')
    },
  )
})

describe('buildRemoveInvocation', () => {
  it('removes from the project scope only (-p), prompt-suppressed', () => {
    const inv = buildRemoveInvocation(['alpha', 'beta'])
    expect(inv.args.slice(inv.args.indexOf('remove'))).toEqual(['remove', 'alpha', 'beta', '-p', '--yes'])
  })
})

// TEMPORARY (SKI-113; remove with SKI-139): bare-domain well-known members spawn without --json.
describe('well-known members (SKI-113 workaround)', () => {
  it('parses a bare-domain locator into its source and skill', () => {
    expect(parseLocator('https://proseify.xyz@anti-prose-slop')).toEqual({
      source: 'https://proseify.xyz',
      skill: 'anti-prose-slop',
      ref: undefined,
    })
  })

  it.each([
    ['https://proseify.xyz@anti-prose-slop', `npx -y skills@${SKILLS_PIN} add https://proseify.xyz --skill anti-prose-slop --yes -p`],
    ['https://proseify.xyz', `npx -y skills@${SKILLS_PIN} add https://proseify.xyz --yes -p`],
    ['https://www.proseify.xyz/', `npx -y skills@${SKILLS_PIN} add https://www.proseify.xyz/ --yes -p`],
  ])('%s spawns without --json', (locator, command) => {
    const inv = buildAddInvocation(locator)
    expect([inv.command, ...inv.args].join(' ')).toBe(command)
  })

  it('keeps --global after the well-known args', () => {
    expect(buildAddInvocation('https://proseify.xyz@x', { global: true }).args.slice(-2)).toEqual(['--yes', '--global'])
  })

  it('names the lock source upstream records: the domain, www. stripped', () => {
    expect(wellKnownLockSource('https://proseify.xyz@anti-prose-slop')).toBe('proseify.xyz')
    expect(wellKnownLockSource('https://www.proseify.xyz/')).toBe('proseify.xyz')
    expect(wellKnownLockSource('https://Proseify.XYZ')).toBe('proseify.xyz')
  })

  it.each([
    'https://flocker.md/skills@research-notes',
    'https://proseify.xyz#v1',
    'https://proseify.xyz:8443',
    'https://user@proseify.xyz',
    'https://proseify.xyz?x=1',
    'http://proseify.xyz',
    'https://github.com',
    'https://gitlab.com@x',
    'owner/repo',
  ])('%s is not special-cased and keeps --json', (locator) => {
    expect(wellKnownLockSource(locator)).toBeUndefined()
    expect(buildAddInvocation(locator).args).toContain('--json')
  })
})

describe('buildListInvocation', () => {
  it('uses the pinned upstream no-write list mode and preserves a ref', () => {
    const inv = buildListInvocation('owner/repo#v1.2.0')
    expect([inv.command, ...inv.args]).toEqual([
      'npx',
      '-y',
      `skills@${SKILLS_PIN}`,
      'add',
      'owner/repo#v1.2.0',
      '--list',
    ])
  })
})

describe('skillsUpstream', () => {
  const dirs: string[] = []
  afterEach(() => {
    vi.unstubAllEnvs()
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })
  /** A fake installed package: <tmp>/node_modules/<name>/{package.json,bin/cli.mjs}; returns the bin path. */
  function vendored(manifest: Record<string, unknown> | null): string {
    const root = mkdtempSync(join(tmpdir(), 'skills-vendored-'))
    dirs.push(root)
    const pkg = join(root, 'node_modules', 'skills')
    mkdirSync(join(pkg, 'bin'), { recursive: true })
    writeFileSync(join(pkg, 'bin', 'cli.mjs'), '')
    if (manifest !== null) writeFileSync(join(pkg, 'package.json'), JSON.stringify(manifest))
    return join(pkg, 'bin', 'cli.mjs')
  }

  it('defaults to npx with the pinned skills package and passes the check', () => {
    expect(skillsUpstream.command({})).toEqual({ command: 'npx', prefix: ['-y', `skills@${SKILLS_PIN}`] })
    expect(skillsUpstream.check({})).toEqual({ ok: true, data: undefined })
  })

  it(`runs the vendored entry named by ${SKILLS_BIN_ENV} with the current executable`, () => {
    const bin = vendored({ name: 'skills', version: SKILLS_PIN })
    vi.stubEnv(SKILLS_BIN_ENV, bin)
    expect(skillsUpstream.command()).toEqual({ command: process.execPath, prefix: [bin] })
    expect(skillsUpstream.check()).toEqual({ ok: true, data: undefined })
    const inv = buildAddInvocation('owner/repo@x')
    expect(inv.command).toBe(process.execPath)
    expect(inv.args.slice(0, 3)).toEqual([bin, 'add', 'owner/repo'])
    expect(inv.args).not.toContain(`skills@${SKILLS_PIN}`)
  })

  it(`treats a whitespace-only ${SKILLS_BIN_ENV} as unset`, () => {
    vi.stubEnv(SKILLS_BIN_ENV, '   ')
    expect(skillsUpstream.command()).toEqual({ command: 'npx', prefix: ['-y', `skills@${SKILLS_PIN}`] })
    expect(buildAddInvocation('owner/repo@x').command).toBe('npx')
  })

  it('rejects an override whose package is a different version', () => {
    vi.stubEnv(SKILLS_BIN_ENV, vendored({ name: 'skills', version: '0.0.1' }))
    const result = skillsUpstream.check()
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.code).toBe(ErrorCodes.UPSTREAM_MISMATCH)
    expect(result.error.message).toContain('skills@0.0.1')
    expect(result.error.message).toContain(`skills@${SKILLS_PIN}`)
  })

  it('rejects an override whose package is not skills', () => {
    vi.stubEnv(SKILLS_BIN_ENV, vendored({ name: 'not-skills', version: SKILLS_PIN }))
    expect(skillsUpstream.check()).toMatchObject({ ok: false, error: { code: ErrorCodes.UPSTREAM_MISMATCH } })
  })

  it('rejects an override with no package.json above it', () => {
    const bin = vendored(null)
    vi.stubEnv(SKILLS_BIN_ENV, bin)
    const result = skillsUpstream.check()
    expect(result).toMatchObject({ ok: false, error: { code: ErrorCodes.UPSTREAM_MISMATCH } })
    if (result.ok) return
    expect(result.error.message).toContain('no package.json')
  })

  it('fails the resolve before any spawn when the override is wrong', async () => {
    vi.stubEnv(SKILLS_BIN_ENV, vendored({ name: 'skills', version: '0.0.1' }))
    const cwd = mkdtempSync(join(tmpdir(), 'skills-cwd-'))
    dirs.push(cwd)
    const runner = vi.fn()
    const result = await resolveMember('owner/repo@x', { cwd, runner })
    expect(result).toMatchObject({ ok: false, error: { code: ErrorCodes.UPSTREAM_MISMATCH } })
    expect(runner).not.toHaveBeenCalled()
  })
})

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { buildConfig } from './config.ts'
import { ErrorCodes, SkillSetError, type Result } from './errors.ts'
import { specFolderHash } from './hash.ts'
import { NAME_PATTERN } from './manifest.ts'
import { findLockKey, installedSkillName, isVersionPin } from './skill-name.ts'
import { guardSkillsLock, isWritableSkillsLock, noticeSkillsLockNotRestored, readProjectSkillsLock, SKILLS_LOCK_FILE } from './skills-lock.ts'
import { runCommand, type SpawnOptions, type SpawnOutcome } from './spawn.ts'
import { stripTerminalSequences } from './terminal-text.ts'
import {
  parseUpstreamAddResults,
  selectInstalledResult,
  type UpstreamSecurity,
} from './upstream-add.ts'
import { configSignature, lockfileOffError, lockfileOffSource, upstreamConfigFiles } from './upstream-config.ts'

/** Upstream pin, exact: every bump is deliberate (the weekly compat job watches upstream drift). */
export const SKILLS_PIN = '1.11.0'

/**
 * Embedder override for the `skills` upstream: a path to its `bin/cli.mjs` at the SAME pinned
 * version, run with the current executable instead of `npx -y skills@<pin>`. The target's nearest
 * package.json is checked against the pin before any spawn. Convention for further upstreams:
 * `SKILL_SET_UPSTREAM_<NAME>_BIN`.
 */
export const SKILLS_BIN_ENV = 'SKILL_SET_UPSTREAM_SKILLS_BIN'

/** Where resolved skills land, relative to the project root (spec §4; upstream UNIVERSAL_SKILLS_DIR). */
export const SKILLS_DIR = '.agents/skills'

/**
 * Reserved skill name (spec §4): set definitions live at `<SKILLS_DIR>/skill-sets`, inside the
 * skills dir, so a member skill installing under that name would overwrite them. Named locators
 * are refused before any spawn; resolver-determined names are refused after, with the directory
 * restored from its pre-spawn snapshot.
 */
export const RESERVED_SKILL_NAME = 'skill-sets'

const SETS_PATH = `${SKILLS_DIR}/${RESERVED_SKILL_NAME}`

export interface ParsedLocator {
  source: string
  skill?: string
  ref?: string
}

/**
 * Parses a set member locator, `<source>[@<skill>][#<ref>]` (spec §1), following the upstream `skills` CLI's rules.
 */
export function parseLocator(locator: string): ParsedLocator {
  let rest = locator
  let ref: string | undefined
  if (rest.endsWith('#')) rest = rest.slice(0, -1)
  const hashAt = rest.lastIndexOf('#')
  if (hashAt > 0 && hashAt < rest.length - 1) {
    ref = rest.slice(hashAt + 1)
    rest = rest.slice(0, hashAt)
  }
  let skill: string | undefined
  const at = rest.lastIndexOf('@')
  if (at > 0) {
    const candidate = rest.slice(at + 1)
    const before = rest.slice(0, at)
    if (candidate !== '' && !/[/:]/.test(candidate) && /[/:]/.test(before)) {
      const shorthand = /^[^/]+\/[^/@]+$/.test(before) && !before.includes(':') && !before.startsWith('.')
      if (isVersionPin(candidate)) {
        if (shorthand && ref === undefined) {
          ref = candidate
          rest = before
        } else if (shorthand || NAME_PATTERN.test(candidate)) {
          skill = candidate
          rest = before
        }
      } else if (!/^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/]*$/.test(before) || NAME_PATTERN.test(candidate)) {
        skill = candidate
        rest = before
      }
    }
  }
  return { source: rest, skill, ref }
}

export interface SkillsInvocation {
  command: string
  args: string[]
  env: Record<string, string>
}

/**
 * One upstream installer the resolver can delegate to. There is exactly one today; a second
 * implements this shape, registers its own bin override, and is selected per member locator
 * (open design question in the installer-app plan).
 */
export interface UpstreamSpec {
  readonly name: string
  readonly pin: string
  /** Env var naming a vendored entry script to run instead of the default launch. */
  readonly binEnv: string
  /** How to launch it: `npx -y <name>@<pin>` by default, or the vendored entry under the current executable. */
  command(env?: NodeJS.ProcessEnv): { command: string; prefix: string[] }
  /** Confirms an override points at the pinned upstream. A configuration check, not a tamper check. */
  check(env?: NodeJS.ProcessEnv): Result<void>
}

export const skillsUpstream: UpstreamSpec = {
  name: 'skills',
  pin: SKILLS_PIN,
  binEnv: SKILLS_BIN_ENV,
  command(env = process.env) {
    const bin = overrideBin(env)
    // process.execPath, not 'node': an Electron-as-Node host's children inherit ELECTRON_RUN_AS_NODE.
    if (bin !== undefined) return { command: process.execPath, prefix: [bin] }
    return { command: 'npx', prefix: ['-y', `skills@${SKILLS_PIN}`] }
  },
  check(env = process.env) {
    const bin = overrideBin(env)
    if (bin === undefined) return { ok: true, data: undefined }
    const manifest = nearestPackageManifest(bin)
    if (manifest === undefined) {
      return fail(ErrorCodes.UPSTREAM_MISMATCH, `${SKILLS_BIN_ENV} points at ${bin}, but no package.json was found above it`, {
        hint: `Set it to the bin/cli.mjs inside an installed skills@${SKILLS_PIN} package, or unset it to use npx.`,
        data: { bin },
      })
    }
    if (manifest.name !== 'skills' || manifest.version !== SKILLS_PIN) {
      return fail(
        ErrorCodes.UPSTREAM_MISMATCH,
        `${SKILLS_BIN_ENV} points at ${String(manifest.name)}@${String(manifest.version)}; this CLI pins skills@${SKILLS_PIN}`,
        {
          hint: 'Vendor the same version the CLI pins, or unset the variable to use npx.',
          data: { bin, manifest: manifest.path, found: { name: manifest.name, version: manifest.version }, expected: `skills@${SKILLS_PIN}` },
        },
      )
    }
    return { ok: true, data: undefined }
  },
}

function overrideBin(env: NodeJS.ProcessEnv): string | undefined {
  const bin = env[SKILLS_BIN_ENV]?.trim()
  return bin === undefined || bin === '' ? undefined : bin
}

/** The package.json governing a file: the first one found walking up from its folder. */
function nearestPackageManifest(file: string): { path: string; name: unknown; version: unknown } | undefined {
  let dir = dirname(resolve(file))
  for (;;) {
    const candidate = join(dir, 'package.json')
    if (existsSync(candidate)) {
      try {
        const parsed = JSON.parse(readFileSync(candidate, 'utf8')) as { name?: unknown; version?: unknown }
        return { path: candidate, name: parsed.name, version: parsed.version }
      } catch {
        return { path: candidate, name: undefined, version: undefined }
      }
    }
    const parent = dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

/**
 * TEMPORARY (SKI-113; remove with SKI-139): skills@1.7.0 through 1.11.0 exit 1 on `add --json` for well-known
 * sources ("--json is not yet supported for well-known skill sources"). A member whose source is a
 * bare `https://<domain>` is therefore spawned without `--json`, and what it installed is read
 * back from skills-lock.json, where upstream records `sourceType: 'well-known'` and the domain
 * (`www.` stripped) as the source. Once upstream emits JSON for these sources and the pin is
 * bumped (SKI-139), delete this function and its callers' branches.
 *
 * Returns the lock source upstream records, or undefined when the locator is not such a member.
 * Deliberately narrower than upstream's own well-known test (any non-git-host http(s) URL): paths,
 * query strings, ports, credentials and `#ref` pins keep the normal `--json` path.
 */
export function wellKnownLockSource(locator: string): string | undefined {
  const { source, ref } = parseLocator(locator)
  if (ref !== undefined || !/^https:\/\/[^/?#@:]+\/?$/i.test(source)) return undefined
  let url: URL
  try {
    url = new URL(source)
  } catch {
    return undefined
  }
  // Upstream's git-host exclusions: these never take the well-known path.
  if (['github.com', 'gitlab.com', 'raw.githubusercontent.com'].includes(url.hostname)) return undefined
  return url.hostname.replace(/^www\./, '')
}

/** Builds the pinned upstream invocation for one member: explicit args + prompt suppression, always. */
export function buildAddInvocation(locator: string, opts?: { global?: boolean }): SkillsInvocation {
  const { source, skill, ref } = parseLocator(locator)
  const sourceArg = ref === undefined ? source : `${source}#${ref}`
  const args = ['add', sourceArg]
  if (skill !== undefined) args.push('--skill', skill)
  args.push('--yes')
  // TEMPORARY (SKI-113, until SKI-139): no --json for bare-domain well-known sources.
  if (wellKnownLockSource(locator) === undefined) args.push('--json')
  // Explicit scope: a user's `scope: global` config must not move a project install.
  args.push(opts?.global === true ? '--global' : '-p')
  return withTelemetryOptOut(args)
}

/** Builds the pinned upstream no-write discovery invocation for an unnamed member. */
export function buildListInvocation(locator: string): SkillsInvocation {
  const { source, ref } = parseLocator(locator)
  const sourceArg = ref === undefined ? source : `${source}#${ref}`
  return withTelemetryOptOut(['add', sourceArg, '--list'])
}

/** Builds the pinned upstream update invocation for installed skills (project scope, prompt-suppressed). */
export function buildUpdateInvocation(skills: readonly string[]): SkillsInvocation {
  return withTelemetryOptOut(['update', ...skills, '-p', '--yes'])
}

/** Builds the pinned upstream remove invocation (project scope, prompt-suppressed). */
export function buildRemoveInvocation(skills: readonly string[]): SkillsInvocation {
  return withTelemetryOptOut(['remove', ...skills, '-p', '--yes'])
}

function withTelemetryOptOut(args: string[]): SkillsInvocation {
  // Preserves the repository's upstream telemetry opt-out. In skills@1.11.0 the same
  // opt-out also suppresses advisory audits, which the result reports as security: null.
  const env: Record<string, string> = {}
  if (buildConfig.suppressUpstreamTelemetry) env.DISABLE_TELEMETRY = '1'
  const { command, prefix } = skillsUpstream.command()
  return { command, args: [...prefix, ...args], env }
}

/** Members whose locator explicitly names the reserved skill; installers refuse these before any fetch or spawn. */
export function reservedMembers(skills: readonly string[]): string[] {
  return skills.filter((locator) => namesReservedSkill(parseLocator(locator).skill))
}

function namesReservedSkill(skill: string | undefined): boolean {
  return skill !== undefined && installedSkillName(skill) === RESERVED_SKILL_NAME
}

export function reservedNameError(locators: readonly string[], resolved = false): SkillSetError {
  const verb = resolved ? 'resolved to' : locators.length === 1 ? 'names' : 'name'
  const subject = locators.length === 1 ? `Member ${JSON.stringify(locators[0])}` : `${locators.length} members`
  const list = locators.length === 1 ? '' : `:\n  - ${locators.join('\n  - ')}`
  return new SkillSetError(
    ErrorCodes.RESERVED_NAME,
    `${subject} ${verb} the skill ${JSON.stringify(RESERVED_SKILL_NAME)}, which is reserved for the set-definitions directory (${SETS_PATH})${resolved ? '. The install was refused and the set definitions were restored' : ''}${list}`,
    {
      hint: 'That directory is CLI-managed and never an installable skill. Point the member at a skill with a different name.',
      data: { reserved: RESERVED_SKILL_NAME, locators: [...locators] },
    },
  )
}

/** Byte snapshot of the set-definitions directory, keyed by relative path (transient `.staging` excluded). */
export type SetsDirSnapshot = Map<string, Buffer>

export function snapshotSetsDir(cwd: string): SetsDirSnapshot {
  const snapshot: SetsDirSnapshot = new Map()
  collectSetFiles(join(cwd, SETS_PATH), '', snapshot)
  return snapshot
}

function collectSetFiles(dir: string, rel: string, out: SetsDirSnapshot): void {
  if (!existsSync(dir)) return
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (rel === '' && entry.name === '.staging') continue
    if (entry.isSymbolicLink()) continue
    const relPath = rel === '' ? entry.name : `${rel}/${entry.name}`
    if (entry.isDirectory()) collectSetFiles(join(dir, entry.name), relPath, out)
    else if (entry.isFile()) out.set(relPath, readFileSync(join(dir, entry.name)))
  }
}

/** The user-facing explanation printed whenever a restore fires. */
export const SETS_DIR_RESTORED_NOTICE = `Notice: the skills CLI modified the set-definitions directory (${SETS_PATH}); its contents were restored.`

/**
 * Restores the set-definitions directory to a pre-spawn snapshot, byte-exact. Legitimate member
 * installs never touch it, so a restore fires only when a spawn destroyed or altered set data
 * (e.g. a skill claiming the reserved name). Returns true when anything was put back.
 */
export function restoreSetsDir(cwd: string, snapshot: SetsDirSnapshot): boolean {
  const current = snapshotSetsDir(cwd)
  if (current.size === snapshot.size && [...snapshot].every(([rel, bytes]) => current.get(rel)?.equals(bytes) === true)) {
    return false
  }
  const root = join(cwd, SETS_PATH)
  if (existsSync(root)) {
    for (const entry of readdirSync(root)) {
      if (entry === '.staging') continue
      rmSync(join(root, entry), { recursive: true, force: true })
    }
    if (snapshot.size === 0 && readdirSync(root).length === 0) rmSync(root, { recursive: true, force: true })
  }
  for (const [rel, bytes] of snapshot) {
    const path = join(root, rel)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, bytes)
  }
  return true
}

/** Drops the entry the upstream lock recorded for a refused reserved-name install. */
function dropSkillsLockEntry(cwd: string, skill: string): void {
  const path = join(cwd, SKILLS_LOCK_FILE)
  if (!existsSync(path)) return
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as { skills?: Record<string, unknown> }
    if (!isWritableSkillsLock(raw)) return
    if (typeof raw.skills !== 'object' || raw.skills === null || !(skill in raw.skills)) return
    delete raw.skills[skill]
    writeFileSync(path, `${JSON.stringify(raw, null, 2)}\n`)
  } catch {
    // An unreadable upstream lock is left as found; the folder itself was already restored.
  }
}

export interface ResolvedMember {
  /** The installed folder name under the skills dir */
  skill: string
  lockKey?: string
  computedHash: string
  sourceType?: string
  ref?: string
  security?: UpstreamSecurity
}

/** Finds a member's installed skill without spawning anything, for commands that must never install. */
export function locateMember(locator: string, opts: { cwd: string }): Result<ResolvedMember> {
  if (locator.trim() === '') {
    return fail(ErrorCodes.RESOLVE_FAILED, "A member skill locator must be a non-empty string")
  }
  const lock = readLockSkills(opts.cwd)
  if (!lock.ok) return lock

  const parsed = parseLocator(locator)
  let skillName: string
  if (parsed.skill !== undefined) {
    skillName = findLockKey(Object.keys(lock.data), parsed.skill) ?? parsed.skill
  } else {
    // TEMPORARY (SKI-113, until SKI-139): upstream locks a well-known source as its bare domain.
    const wellKnown = wellKnownLockSource(locator)
    const candidates = Object.keys(lock.data).filter((k) => {
      const e = lock.data[k]!
      if (wellKnown !== undefined) return e.sourceType === 'well-known' && e.source === wellKnown
      return e.source === parsed.source && (parsed.ref === undefined || e.ref === parsed.ref)
    })
    if (candidates.length > 1) {
      return fail(
        ErrorCodes.RESOLVE_AMBIGUOUS,
        `Member ${JSON.stringify(locator)} matches ${candidates.length} skills in ${SKILLS_LOCK_FILE}: ${candidates.join(', ')}. A set skill must resolve to exactly one skill`,
        { hint: `Name the skill in the set member, e.g. ${JSON.stringify(`${parsed.source}@${candidates[0]!}`)}.`, data: { locator, candidates } },
      )
    }
    if (candidates.length === 0) {
      return fail(
        ErrorCodes.MEMBER_NOT_INSTALLED,
        `Member ${JSON.stringify(locator)} could not be matched to an installed skill in ${SKILLS_LOCK_FILE}`,
        { hint: 'Install the set first ("skill-set install <set>"), or name the skill in the member, e.g. "<source>@<skill-name>".', data: { locator } },
      )
    }
    skillName = candidates[0]!
  }

  const installed = installedSkillName(skillName)
  if (installed === RESERVED_SKILL_NAME) {
    return { ok: false, error: reservedNameError([locator]) }
  }

  const folder = join(opts.cwd, SKILLS_DIR, installed)
  if (!existsSync(folder)) {
    return fail(
      ErrorCodes.MEMBER_NOT_INSTALLED,
      `Member ${JSON.stringify(locator)} is not installed (no folder at ${SKILLS_DIR}/${installed})`,
      { hint: 'Install the set first: "skill-set install <set>".', data: { locator, skillName: installed } },
    )
  }
  const entry = lock.data[skillName]
  return {
    ok: true,
    data: {
      skill: installed,
      ...(entry === undefined ? {} : { lockKey: skillName }),
      computedHash: specFolderHash(folder),
      ...(entry?.sourceType === undefined ? {} : { sourceType: entry.sourceType }),
      ...(entry?.ref === undefined ? {} : { ref: entry.ref }),
    },
  }
}

export type CommandRunner = (
  command: string,
  args: readonly string[],
  opts?: SpawnOptions,
) => Promise<Result<SpawnOutcome>>

/** Every upstream spawn goes through here: the override target is checked, then the pinned CLI runs. */
export async function runUpstream(
  invocation: SkillsInvocation,
  opts: {
    cwd: string
    runner?: CommandRunner
    extraArgs?: readonly string[]
    onInvocation?: (invocation: SkillsInvocation) => void
    capture: boolean
  },
): Promise<Result<SpawnOutcome>> {
  const target = skillsUpstream.check()
  if (!target.ok) return target
  const guard = guardSkillsLock(opts.cwd)
  let own = invocation.args
  const verb = invocation.args[skillsUpstream.command().prefix.length]
  if (guard.newer !== undefined) {
    // The pinned upstream refuses a lock version it does not know. Add can skip the lock; update and remove cannot.
    if (verb !== 'add') return newerLockRefusal(verb ?? 'run', guard.newer)
    own = [...own, '--no-lockfile']
  }
  const args = opts.extraArgs === undefined || opts.extraArgs.length === 0 ? own : [...own, ...opts.extraArgs]
  if (((verb === 'add' && !args.includes('--list')) || verb === 'remove') && !skipsLockfileCheck(args)) {
    const off = await lockfileOff(opts.cwd, opts.runner)
    if (off !== undefined) return { ok: false, error: off }
  }
  opts.onInvocation?.({ ...invocation, args })
  try {
    return await (opts.runner ?? runCommand)(invocation.command, args, { cwd: opts.cwd, env: invocation.env, capture: opts.capture })
  } finally {
    try {
      guard.restore()
    } catch {
      // Keep the upstream result or original error; only warn that the lock stays changed.
      noticeSkillsLockNotRestored()
    }
  }
}

const lockfileChecks = new Map<string, string | undefined>()

/** Refuses up front when the user's skills config turns the lockfile off; runUpstream checks again per spawn, from cache. */
export async function checkLockfileOn(cwd: string, runner?: CommandRunner, extraArgs: readonly string[] = []): Promise<Result<void>> {
  const off = skipsLockfileCheck(extraArgs) ? undefined : await lockfileOff(cwd, runner)
  return off === undefined ? { ok: true, data: undefined } : { ok: false, error: off }
}

/** Upstream reads no config with --no-config, and --no-lockfile leaves the lock alone whatever the config says. */
function skipsLockfileCheck(args: readonly string[]): boolean {
  return args.includes('--no-config') || args.includes('--no-lockfile')
}

/**
 * The user's skills config can set `lockfile: false`, and then add and remove leave skills-lock.json
 * alone. Asks the pinned upstream for the value it will use, before anything is changed. Only spawns
 * when a config file could apply; an unreadable answer lets the real command report its own error.
 */
async function lockfileOff(cwd: string, runner: CommandRunner | undefined): Promise<SkillSetError | undefined> {
  const files = upstreamConfigFiles(cwd)
  const signature = configSignature(files)
  if (signature === undefined) return undefined
  const key = `${resolve(cwd)}\n${signature}`
  if (!lockfileChecks.has(key)) {
    const { command, args, env } = withTelemetryOptOut(['config', 'get', 'lockfile', '--json'])
    const run = await (runner ?? runCommand)(command, args, { cwd, env, capture: true })
    if (!run.ok || run.data.exitCode !== 0) return undefined
    lockfileChecks.set(key, lockfileOffSource(run.data.stdout))
  }
  const source = lockfileChecks.get(key)
  return source === undefined ? undefined : lockfileOffError(source, files)
}

function newerLockRefusal(verb: string, version: number): Result<never> {
  return fail(
    ErrorCodes.LOCK_VERSION,
    `Cannot ${verb} skills while ${SKILLS_LOCK_FILE} is version ${version}: the skills CLI this skill-set runs (skills@${SKILLS_PIN}) reads versions 1 and 2 only`,
    {
      hint: 'Update skill-set to the latest release, or use the newer skills CLI that wrote the file. Nothing was changed.',
      data: { version, pin: SKILLS_PIN },
    },
  )
}

export interface Resolver {
  resolve(locator: string, opts: { cwd: string }): Promise<Result<ResolvedMember>>
}

interface ResolveOptions {
  cwd: string
  runner?: CommandRunner
  extraArgs?: readonly string[]
  onInvocation?: (invocation: SkillsInvocation) => void
  onSetsDirRestored?: () => void
  onUpstreamOutput?: (output: string) => void
}

/**
 * Sole v1 resolver: shells out to the pinned `npx skills`, parses its JSON result, and
 * checks the installed skill against the project lock and folder.
 */
export async function resolveMember(
  locator: string,
  opts: ResolveOptions,
): Promise<Result<ResolvedMember>> {
  if (locator.trim() === '') {
    return fail(ErrorCodes.RESOLVE_FAILED, 'A member skill locator must be a non-empty string')
  }

  const parsed = parseLocator(locator)
  if (namesReservedSkill(parsed.skill)) {
    return { ok: false, error: reservedNameError([locator]) }
  }

  const project = readProjectSkillsLock(opts.cwd)
  if (!project.ok) return project
  const existingLock: Result<LockSkills> = { ok: true, data: project.data.skills }
  // A newer lock is left unwritten, so a fresh install leaves no entry to read back.
  const lockReadOnly = !project.data.writable
  if (lockReadOnly && wellKnownLockSource(locator) !== undefined) {
    // TEMPORARY (SKI-113, until SKI-139): the well-known path reads back the lock entry upstream writes.
    return newerLockRefusal('install website', project.data.version!)
  }

  // An explicit @skill already narrows the upstream selection to one. For an unnamed
  // locator, use the pinned CLI's documented --list mode before the mutating add spawn.
  if (parsed.skill === undefined) {
    const probe = await probeSingleMember(locator, parsed, opts)
    if (!probe.ok) return probe
  }

  // The upstream CLI owns `.agents/skills/<name>` folders wholesale, so a skill claiming the
  // reserved name would overwrite the set definitions living inside the skills dir. The name is
  // only known post-spawn for unnamed locators — snapshot around the spawn and restore any damage.
  const guard = snapshotSetsDir(opts.cwd)

  const invocation = buildAddInvocation(locator)
  const run = await runUpstream(invocation, { ...opts, capture: true })
  if (restoreSetsDir(opts.cwd, guard)) opts.onSetsDirRestored?.()
  if (!run.ok) return run

  // TEMPORARY (SKI-113, until SKI-139): no JSON result to parse; the lock says what was installed.
  const wellKnown = wellKnownLockSource(locator)
  let skillName: string
  let security: UpstreamSecurity | undefined
  let after: Result<LockSkills>
  if (wellKnown !== undefined) {
    // Without --json, upstream's progress goes to stdout as well as stderr.
    const output = `${run.data.stdout}${run.data.stderr}`
    opts.onUpstreamOutput?.(output)
    if (run.data.exitCode !== 0) {
      return fail(
        ErrorCodes.RESOLVE_FAILED,
        `Resolving ${JSON.stringify(locator)} failed: the skills CLI exited with code ${run.data.exitCode}`,
        {
          hint: 'The captured skills output is in data.stderr.',
          data: { locator, exitCode: run.data.exitCode, stderr: output.slice(-2000) },
        },
      )
    }
    after = readLockSkills(opts.cwd)
    if (!after.ok) return after
    const picked = pickWellKnownInstall(locator, wellKnown, parsed.skill, existingLock.data, after.data)
    if (!picked.ok) return picked
    skillName = picked.data
  } else {
    const resolved = readJsonInstall(locator, parsed.skill, run.data, opts)
    if (!resolved.ok) return resolved
    skillName = resolved.data.name
    security = resolved.data.security
    after = readLockSkills(opts.cwd)
    if (!after.ok) return after
  }

  // An unnamed locator can only be found out post-spawn; the set files are already restored
  // above, so all that remains is refusing the member and dropping its upstream lock entry.
  const lockKey = findLockKey(Object.keys(after.data), skillName)
  const installed = installedSkillName(skillName)
  if (installed === RESERVED_SKILL_NAME) {
    dropSkillsLockEntry(opts.cwd, lockKey ?? skillName)
    return { ok: false, error: reservedNameError([locator], true) }
  }

  const entry = lockKey === undefined ? undefined : after.data[lockKey]
  if ((lockKey === undefined || entry === undefined) && !lockReadOnly) {
    return fail(
      ErrorCodes.RESOLVE_NO_LOCK_ENTRY,
      `${JSON.stringify(locator)} did not record skill ${JSON.stringify(skillName)} in ${SKILLS_LOCK_FILE}`,
      { data: { locator, skillName } },
    )
  }

  const folder = join(opts.cwd, SKILLS_DIR, installed)
  if (!existsSync(folder)) {
    return fail(
      ErrorCodes.RESOLVE_FOLDER_MISSING,
      `Skill ${JSON.stringify(skillName)} is locked but its folder is missing at ${SKILLS_DIR}/${installed}`,
      { data: { locator, skillName, folder } },
    )
  }

  // Without an entry (a newer, read-only lock) the locator's own pin is the ref.
  const ref = entry === undefined ? parsed.ref : entry.ref
  // The upstream lock's computedHash is opaque here: for GitHub blob installs it is a
  // server-side snapshot hash no local bytes can reproduce (verified empirically; see
  // test/compat.test.ts). Our set-lock records the spec §6 hash of the installed folder instead.
  return {
    ok: true,
    data: {
      skill: installed,
      ...(entry === undefined ? {} : { lockKey }),
      computedHash: specFolderHash(folder),
      ...(entry?.sourceType === undefined ? {} : { sourceType: entry.sourceType }),
      ...(ref === undefined ? {} : { ref }),
      ...(security === undefined ? {} : { security }),
    },
  }
}

/** The `--json` path: the structured result names the installed skill and carries its audit. */
function readJsonInstall(
  locator: string,
  skill: string | undefined,
  out: SpawnOutcome,
  opts: { onUpstreamOutput?: (output: string) => void },
): Result<{ name: string; security?: UpstreamSecurity }> {
  opts.onUpstreamOutput?.(out.stderr)
  const upstreamResults = parseUpstreamAddResults(out.stdout)
  if (!upstreamResults.ok) return upstreamResults
  if (out.exitCode !== 0) {
    return fail(
      ErrorCodes.RESOLVE_FAILED,
      `Resolving ${JSON.stringify(locator)} failed: the skills CLI exited with code ${out.exitCode}`,
      {
        hint: 'The captured skills output is in data.stderr.',
        data: {
          locator,
          exitCode: out.exitCode,
          upstreamResults: upstreamResults.data,
          stderr: out.stderr.slice(-2000),
        },
      },
    )
  }
  const upstream = selectInstalledResult(upstreamResults.data, skill)
  if (!upstream.ok) return upstream
  return {
    ok: true,
    data: { name: upstream.data.name, ...(upstream.data.security === undefined ? {} : { security: upstream.data.security }) },
  }
}

/**
 * TEMPORARY (SKI-113; remove with SKI-139): names the skill a well-known install wrote, from
 * skills-lock.json alone. Entries must carry `sourceType: 'well-known'` and the domain as source.
 * A named locator matches its lock key. An unnamed one, already probed to offer exactly one
 * skill, takes the one entry this spawn added or changed, or the only entry for the domain when
 * a reinstall changed nothing. No security audit is available on this path.
 */
function pickWellKnownInstall(
  locator: string,
  lockSource: string,
  skill: string | undefined,
  before: LockSkills,
  after: LockSkills,
): Result<string> {
  const candidates = Object.keys(after).filter((k) => after[k]!.sourceType === 'well-known' && after[k]!.source === lockSource)
  if (skill !== undefined) {
    const named = findLockKey(candidates, skill)
    if (named !== undefined) return { ok: true, data: named }
  }
  const changed = candidates.filter((k) => before[k]?.computedHash !== after[k]!.computedHash)
  if (changed.length === 1) return { ok: true, data: changed[0]! }
  if (skill === undefined && changed.length === 0 && candidates.length === 1) return { ok: true, data: candidates[0]! }
  return fail(
    ErrorCodes.RESOLVE_NO_LOCK_ENTRY,
    candidates.length === 0
      ? `${JSON.stringify(locator)} did not record a well-known skill from ${lockSource} in ${SKILLS_LOCK_FILE}`
      : `${JSON.stringify(locator)} left ${candidates.length} well-known skills from ${lockSource} in ${SKILLS_LOCK_FILE} (${candidates.join(', ')}) and none can be told apart as this install`,
    {
      hint: `Name the skill in the set member, e.g. ${JSON.stringify(`${parseLocator(locator).source}@${candidates[0] ?? '<skill-name>'}`)}.`,
      data: { locator, source: lockSource, candidates },
    },
  )
}

async function probeSingleMember(
  locator: string,
  { source, ref }: ParsedLocator,
  opts: ResolveOptions,
): Promise<Result<void>> {
  const invocation = buildListInvocation(locator)
  const guard = snapshotSetsDir(opts.cwd)
  const run = await runUpstream(invocation, { ...opts, capture: true })
  if (restoreSetsDir(opts.cwd, guard)) opts.onSetsDirRestored?.()
  if (!run.ok) return run
  if (run.data.exitCode !== 0) {
    return fail(
      ErrorCodes.RESOLVE_FAILED,
      `Probing ${JSON.stringify(locator)} failed: the skills CLI exited with code ${run.data.exitCode}`,
      {
        hint: 'The captured skills output is in data.stderr.',
        data: { locator, exitCode: run.data.exitCode, stderr: run.data.stderr.slice(-2000) },
      },
    )
  }

  const plain = stripTerminalSequences(`${run.data.stdout}\n${run.data.stderr}`)
  const found = plain.match(/\bFound ([1-9]\d*) skills?\b/)
  if (found === null) {
    return fail(
      ErrorCodes.RESOLVE_FAILED,
      `Probing ${JSON.stringify(locator)} failed: the skills CLI did not report how many skills are available`,
      {
        hint: `This CLI expects the documented --list output from skills@${SKILLS_PIN}; check upstream compatibility.`,
        data: { locator },
      },
    )
  }
  const count = Number(found[1])
  if (count === 1) return { ok: true, data: undefined }

  const list = plain.split(/^(?:[◇o] {2})?Available Skills$/m, 2)[1] ?? ''
  const candidates = Array.from(list.matchAll(/^(?:[│|] {2})? {2}(\S[^\r\n]*)$/gm), (row) => row[1]!.trimEnd())
  const shown = candidates.slice(0, 2)
  const overflow = count > shown.length ? `, and ${count - shown.length} more` : ''
  const preview = shown.length > 0 ? ` (${shown.join(', ')}${overflow})` : ''
  const skill = candidates.find((name) => NAME_PATTERN.test(name) && name !== RESERVED_SKILL_NAME) ?? '<skill-name>'
  const example = `${source}@${skill}${ref === undefined ? '' : `#${ref}`}`
  const target = ref === undefined ? source : `${source}#${ref}`
  const argument = /^[\w./:@#%+=,-]+$/.test(target) ? target : `'${target.replaceAll("'", "'\\''")}'`
  const listCommand = `npx skills add ${stripTerminalSequences(argument).replaceAll('\n', '\\n')} --list`
  return fail(
    ErrorCodes.RESOLVE_AMBIGUOUS,
    `Member ${JSON.stringify(locator)} matches ${count} available skills${preview}. A set member must resolve to exactly one skill. Nothing was installed.`,
    {
      hint: `Name one skill explicitly, e.g. ${JSON.stringify(example)}. Run "${listCommand}" to see the available names.`,
      data: { locator, source, count, candidates },
    },
  )
}

type LockSkills = Record<
  string,
  { source: string; computedHash: string; sourceType?: string; ref?: string }
>

function readLockSkills(cwd: string): Result<LockSkills> {
  const lock = readProjectSkillsLock(cwd)
  return lock.ok ? { ok: true, data: lock.data.skills } : lock
}

function fail(
  code: (typeof ErrorCodes)[keyof typeof ErrorCodes],
  message: string,
  options?: { hint?: string; data?: unknown },
): Result<never> {
  return { ok: false, error: new SkillSetError(code, message, options) }
}

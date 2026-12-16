import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { ErrorCodes, SkillSetError, type Result } from '../errors.ts'
import { SKILL_SET_MD_FILENAME } from '../generate.ts'
import { DRAFT_SCHEMA_URL, MANIFEST_SUFFIX, NAME_PATTERN } from '../manifest.ts'
import { loadLockIfPresent, SETS_DIR, setPaths, writeIndex, writeSetPage } from '../project.ts'
import { reservedMembers, reservedNameError } from '../resolver.ts'
import { refuseNewerSkillsLock } from '../skills-lock.ts'
import { installSet } from './install.ts'
import { plural, splitFlags, usageError, type CommandContext, type CommandResult } from './context.ts'

export const INIT_USAGE = 'skill-set init <set> <locator> [locators...]'

export async function cmdInit(args: string[], ctx: CommandContext): Promise<CommandResult> {
  const split = splitFlags(args, [], INIT_USAGE)
  if (!split.ok) return split
  const [name, ...locators] = split.data.positionals
  if (name === undefined) return usageError('init needs a set name', INIT_USAGE)
  if (!NAME_PATTERN.test(name) || name.length > 64) {
    return usageError(
      `${JSON.stringify(name)} is not a valid set name (lowercase alphanumerics and single hyphens, max 64 chars)`,
      INIT_USAGE,
    )
  }
  if (locators.length === 0) {
    // The schema requires at least one member, so an empty scaffold would be invalid on arrival.
    return usageError(
      'init needs at least one member locator — a skill-set cannot be empty',
      `${INIT_USAGE}, e.g. skill-set init ${name} vercel-labs/skills@find-skills`,
    )
  }
  const reserved = reservedMembers(locators)
  if (reserved.length > 0) return { ok: false, error: reservedNameError(reserved) }

  const paths = setPaths(ctx.cwd, name)
  const relative = `${SETS_DIR}/${name}/${name}${MANIFEST_SUFFIX}`
  if (existsSync(paths.manifest)) {
    return {
      ok: false,
      error: new SkillSetError(ErrorCodes.SET_EXISTS, `Set ${JSON.stringify(name)} already exists at ${relative}`, {
        hint: 'Edit the existing manifest instead; skill-set never overwrites a set definition.',
        data: { name, manifest: relative },
      }),
    }
  }

  ctx.ui.out(`Creating skill-set ${JSON.stringify(name)}...`)

  if (ctx.dryRun) {
    ctx.ui.out(ctx.ui.style('dim', `would write: ${relative} (${plural(locators.length, 'skill')})`))
    ctx.ui.out(`${ctx.ui.style('green', '✓')} dry run — no files changed`)
    return { ok: true, data: { name, dryRun: true, manifest: relative, members: locators.length } }
  }

  // init itself never uses skills-lock.json, but the install it offers does. On a lock that install
  // must refuse, ask first, so an accepted offer stops before the manifest is written.
  const supported = refuseNewerSkillsLock(ctx.cwd)
  if (!supported.ok) {
    const wanted = await offerInstall(ctx)
    if (!wanted.ok) return wanted
    if (wanted.data) return supported
  }

  mkdirSync(paths.dir, { recursive: true })
  const manifest = { $schema: DRAFT_SCHEMA_URL, name, version: '0.1.0', skills: locators }
  writeFileSync(paths.manifest, `${JSON.stringify(manifest, null, 2)}\n`)
  ctx.ui.out(`${ctx.ui.style('green', '✓')} Created skill-set ${JSON.stringify(name)} — ${relative} (${plural(locators.length, 'skill')})`)
  ctx.ui.progress({ event: 'set:written', path: relative })

  const proceed = supported.ok ? await offerInstall(ctx) : { ok: true as const, data: false }
  if (!proceed.ok) return proceed
  if (proceed.data) {
    const install = await installSet(ctx, name)
    if (!install.ok) return install
    const lock = loadLockIfPresent(ctx.cwd, name)
    if (!lock.ok) return lock
    const page = writeSetPage(ctx.cwd, manifest, lock.data)
    const index = writeIndex(ctx.cwd)
    if (!index.ok) return index
    ctx.ui.out(`${ctx.ui.style('green', '✓')} Generated ${page} and ${index.data}`)
    ctx.ui.progress({ event: 'pages:built' })
    return { ok: true, data: { name, manifest: relative, members: locators.length, install: install.data, page, index: index.data } }
  }

  ctx.ui.out(ctx.ui.style('dim', 'Next:'))
  ctx.ui.out(ctx.ui.style('dim', `  install the set's skills with "skill-set install ${name}"`))
  ctx.ui.out(ctx.ui.style('dim', `  generate ${SKILL_SET_MD_FILENAME} and the index with "skill-set build" after installing`))
  return { ok: true, data: { name, manifest: relative, members: locators.length } }
}

/** A convenience offer, not a gate: silently declined when no prompt is possible. */
function offerInstall(ctx: CommandContext): Promise<Result<boolean>> {
  return ctx.ui.confirm(`Install the skills and generate the set files now?`, { optional: true })
}

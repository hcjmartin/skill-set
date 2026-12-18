import { ErrorCodes, SkillSetError } from '../errors.ts'
import { LOCK_SUFFIX } from '../lock.ts'
import { loadLockIfPresent, loadManifest, SETS_DIR, writeIndex, writeSetPage } from '../project.ts'
import { buildUpdateInvocation, locateMember, restoreSetsDir, runUpstream, SETS_DIR_RESTORED_NOTICE, snapshotSetsDir } from '../resolver.ts'
import { refuseNewerSkillsLock } from '../skills-lock.ts'
import { lockSet } from './lock.ts'
import { formatInvocation, plural, splitFlags, usageError, type CommandContext, type CommandResult } from './context.ts'

export const UPDATE_USAGE = 'skill-set update <set>'

export async function cmdUpdate(args: string[], ctx: CommandContext): Promise<CommandResult> {
  const split = splitFlags(args, [], UPDATE_USAGE)
  if (!split.ok) return split
  const [name, ...extra] = split.data.positionals
  if (name === undefined || extra.length > 0) return usageError('update takes exactly one set name', UPDATE_USAGE)

  const supported = refuseNewerSkillsLock(ctx.cwd)
  if (!supported.ok) return supported

  const manifest = loadManifest(ctx.cwd, name)
  if (!manifest.ok) return manifest

  // Every member must be locatable before anything updates — aggregate what is not.
  const members: Array<{ locator: string; skill: string }> = []
  const skills = new Set<string>()
  const problems: string[] = []
  for (const locator of manifest.data.skills) {
    const located = locateMember(locator, { cwd: ctx.cwd })
    if (located.ok) {
      members.push({ locator, skill: located.data.skill })
      skills.add(located.data.lockKey ?? located.data.skill)
    } else problems.push(`${locator}: ${located.error.message}`)
  }
  if (problems.length > 0) {
    return {
      ok: false,
      error: new SkillSetError(
        ErrorCodes.MEMBER_NOT_INSTALLED,
        `Cannot update ${JSON.stringify(name)} — ${problems.length} skills are not installed:\n  - ${problems.join('\n  - ')}`,
        { hint: `Install the set first: "skill-set install ${name}".`, data: { name, problems } },
      ),
    }
  }

  const names = [...skills]
  const invocation = buildUpdateInvocation(names)
  ctx.ui.out(`Update plan for skill-set ${JSON.stringify(name)} — ${plural(names.length, 'skill')} with npx skills:`)
  for (const member of members) ctx.ui.out(`  ${member.locator} → ${member.skill}`)
  if (ctx.dryRun) {
    ctx.ui.out(ctx.ui.style('dim', `would run: ${formatInvocation(invocation, ctx.passthrough)}`))
    ctx.ui.out(`${ctx.ui.style('green', '✓')} dry run — no skills updated, no files changed`)
    return { ok: true, data: { name, dryRun: true, wouldUpdate: names, members } }
  }

  ctx.ui.out(ctx.ui.style('yellow', `mutation boundary: ${formatInvocation(invocation, ctx.passthrough)}`))
  if (!ctx.ui.json && ctx.ui.interactive && !ctx.ui.yes) {
    const confirmed = await ctx.ui.confirm('Run this update command now?')
    if (!confirmed.ok) return confirmed
    if (!confirmed.data) {
      ctx.ui.out('Aborted — no skills updated, no files changed.')
      return { ok: true, data: { name, updated: false } }
    }
  }

  ctx.ui.out(ctx.ui.style('dim', `running: ${formatInvocation(invocation, ctx.passthrough)}`))
  members.forEach((member, i) => ctx.ui.progress({ event: 'member:start', locator: member.locator, index: i + 1, total: members.length }))
  const failAll = (code: string, message: string): void => {
    for (const member of members) ctx.ui.progress({ event: 'member:failed', locator: member.locator, code, message })
  }
  // Set definitions live inside the skills dir; every upstream spawn is bracketed so they survive.
  const guard = snapshotSetsDir(ctx.cwd)
  const run = await runUpstream(invocation, { cwd: ctx.cwd, runner: ctx.runner, extraArgs: ctx.passthrough, capture: ctx.ui.json })
  if (restoreSetsDir(ctx.cwd, guard)) ctx.ui.out(ctx.ui.style('yellow', SETS_DIR_RESTORED_NOTICE))
  if (!run.ok) {
    failAll(run.error.code, run.error.message)
    return run
  }
  if (run.data.exitCode !== 0) {
    const message = `Updating ${JSON.stringify(name)} failed: the skills CLI exited with code ${run.data.exitCode}`
    failAll(ErrorCodes.RESOLVE_FAILED, message)
    return {
      ok: false,
      error: new SkillSetError(
        ErrorCodes.RESOLVE_FAILED,
        message,
        {
          hint: ctx.ui.json ? 'The captured skills output is in data.stderr.' : 'See the skills output above for the cause.',
          data: {
            name,
            exitCode: run.data.exitCode,
            ...(ctx.ui.json ? { stderr: run.data.stderr.slice(-2000) } : {}),
          },
        },
      ),
    }
  }

  for (const member of members) {
    const located = locateMember(member.locator, { cwd: ctx.cwd })
    ctx.ui.progress(
      located.ok
        ? { event: 'member:done', locator: member.locator, skill: located.data.skill, computedHash: located.data.computedHash }
        : { event: 'member:failed', locator: member.locator, code: located.error.code, message: located.error.message },
    )
  }

  // Content may have changed: re-lock only if a lock existed, then refresh generated files.
  const existing = loadLockIfPresent(ctx.cwd, name)
  if (!existing.ok) return existing
  let setHash: string | undefined
  if (existing.data !== undefined) {
    const relocked = lockSet(ctx.cwd, name, manifest.data)
    if (!relocked.ok) return relocked
    setHash = relocked.data.setHash
    ctx.ui.out(`${ctx.ui.style('green', '✓')} Re-locked ${name} — setHash ${setHash}`)
    ctx.ui.progress({ event: 'lock:written', path: `${SETS_DIR}/${name}/${name}${LOCK_SUFFIX}` })
  } else {
    ctx.ui.out(ctx.ui.style('dim', `No set-lock to refresh; create one with "skill-set lock ${name}".`))
  }
  const lock = loadLockIfPresent(ctx.cwd, name)
  if (!lock.ok) return lock
  writeSetPage(ctx.cwd, manifest.data, lock.data)
  const index = writeIndex(ctx.cwd)
  if (!index.ok) return index
  ctx.ui.progress({ event: 'pages:built' })

  return { ok: true, data: { name, updated: names, relocked: setHash !== undefined, setHash } }
}

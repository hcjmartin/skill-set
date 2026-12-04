import { z } from 'zod'
import { ErrorCodes, SkillSetError, type Result } from './errors.ts'
import { terminalLabel } from './terminal-text.ts'

const securitySchema = z
  .object({
    gen: z.string().optional(),
    socket: z.string().optional(),
    snyk: z.string().optional(),
    details: z.string().optional(),
  })
  .nullable()

const addResultSchema = z.object({
  name: z.string().min(1).optional(),
  status: z.enum(['installed', 'skipped', 'failed']),
  source: z.string().optional(),
  ref: z.string().nullable().optional(),
  hash: z.string().nullable().optional(),
  path: z.string().optional(),
  scope: z.enum(['project', 'global']).optional(),
  agents: z.array(z.string()).optional(),
  mode: z.string().optional(),
  security: securitySchema.optional(),
  reason: z.string().optional(),
  error: z.string().optional(),
})

const addResultsSchema = z.array(addResultSchema)

export type UpstreamSecurity = z.infer<typeof securitySchema>
export type UpstreamAddResult = z.infer<typeof addResultSchema>

export interface UpstreamInstalledResult extends UpstreamAddResult {
  name: string
  status: 'installed'
}

/** Parses the stable `skills add --json` stdout contract. */
export function parseUpstreamAddResults(stdout: string): Result<UpstreamAddResult[]> {
  let value: unknown
  try {
    value = JSON.parse(stdout)
  } catch (cause) {
    return invalidOutput('The skills CLI did not return valid JSON', cause)
  }
  const parsed = addResultsSchema.safeParse(value)
  if (!parsed.success) {
    return invalidOutput('The skills CLI returned JSON with an unsupported structure', parsed.error)
  }
  return { ok: true, data: parsed.data }
}

/** Selects the one installed skill that corresponds to a set member. */
export function selectInstalledResult(
  results: readonly UpstreamAddResult[],
  expectedName?: string,
): Result<UpstreamInstalledResult> {
  const failed = results.filter((entry) => entry.status === 'failed')
  if (failed.length > 0) {
    return upstreamFailure(failed.map((entry) => entry.error ?? `${entry.name ?? 'skill'} failed`).join('; '), results)
  }

  const installed = results.filter(
    (entry): entry is UpstreamInstalledResult =>
      entry.status === 'installed' && entry.name !== undefined && (expectedName === undefined || entry.name === expectedName),
  )
  if (installed.length === 1) return { ok: true, data: installed[0]! }

  const skipped = results.filter((entry) => entry.status === 'skipped')
  if (skipped.length > 0) {
    return upstreamFailure(skipped.map((entry) => entry.reason ?? `${entry.name ?? 'skill'} was skipped`).join('; '), results)
  }

  const expectation = expectedName === undefined ? 'one installed skill' : `the installed skill ${JSON.stringify(expectedName)}`
  return invalidOutput(`The skills CLI JSON did not identify ${expectation}`)
}

export type SecurityLevel = 'pass' | 'none' | 'warning' | 'issue'

export interface SecurityFinding {
  provider: 'Audit' | 'Gen' | 'Socket' | 'Snyk'
  value: string
  level: SecurityLevel
}

/**
 * Classifies upstream security labels for the human summary. Values keep the provider's
 * wording but have terminal escapes and control characters removed; `--json` keeps the raw object.
 */
export function securityFindings(security: UpstreamSecurity | undefined): SecurityFinding[] {
  if (security == null) return [{ provider: 'Audit', value: 'no findings returned', level: 'none' }]
  const values: Array<[SecurityFinding['provider'], string | undefined]> = [
    ['Gen', security.gen],
    ['Socket', security.socket],
    ['Snyk', security.snyk],
  ]
  const findings = values.flatMap(([provider, raw]) => {
    if (raw === undefined) return []
    const value = terminalLabel(raw)
    return [{ provider, value, level: classifySecurityValue(value) }]
  })
  return findings.length === 0 ? [{ provider: 'Audit', value: 'no findings returned', level: 'none' }] : findings
}

const SECURITY_LEVEL_RANK: Record<SecurityLevel, number> = { none: 0, pass: 1, warning: 2, issue: 3 }

/** A value such as `0 low, 2 high` takes the worst level of its clauses. */
function classifySecurityValue(value: string): SecurityLevel {
  const clauses = value
    .toLowerCase()
    .split(/[,;|/]|\b(?:and|but)\b/)
    .map((clause) => clause.trim())
    .filter((clause) => clause !== '')
  if (clauses.length === 0) return 'warning'
  return clauses.map(classifySecurityClause).reduce((worst, level) =>
    SECURITY_LEVEL_RANK[level] > SECURITY_LEVEL_RANK[worst] ? level : worst,
  )
}

function classifySecurityClause(clause: string): SecurityLevel {
  if (isZeroFinding(clause)) return 'pass'
  // A negated pass word never passes: `not safe` and `isn't safe` are issues, `not passed` a warning.
  if (/(?:\bnot|\bisn['’]t) (?:safe|clean)\b/.test(clause)) return 'issue'
  if (/(?:\bnot|\bisn['’]t) (?:passed?|none)\b/.test(clause)) return 'warning'
  if (/\b(critical|high|unsafe|malicious|blocked|failed?|danger(?:ous)?)\b/.test(clause)) return 'issue'
  if (/\b(low|medium|warn(?:ing)?|review|unknown|unavailable|pending)\b/.test(clause)) return 'warning'
  if (/\b(safe|passed?|clean|none)\b/.test(clause)) return 'pass'
  return 'warning'
}

/** `no high alerts`, `0 critical`, `none`, `critical: 0` — but never a clause carrying a non-zero count. */
function isZeroFinding(clause: string): boolean {
  if (/[1-9]/.test(clause)) return false
  return /^(?:no|0|zero|none)\b/.test(clause) || /^[a-z][a-z ]*:\s*0$/.test(clause)
}

function invalidOutput(message: string, cause?: unknown): Result<never> {
  return {
    ok: false,
    error: new SkillSetError(ErrorCodes.RESOLVE_FAILED, message, {
      hint: 'The pinned skills CLI changed its add --json contract. Check upstream compatibility.',
      ...(cause === undefined ? {} : { cause }),
    }),
  }
}

function upstreamFailure(message: string, results: readonly UpstreamAddResult[]): Result<never> {
  return {
    ok: false,
    error: new SkillSetError(ErrorCodes.RESOLVE_FAILED, `The skills CLI did not install the member: ${message}`, {
      data: { upstreamResults: results },
    }),
  }
}

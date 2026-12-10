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
      entry.status === 'installed' &&
      entry.name !== undefined &&
      // Upstream `filterSkills` matches --skill case-insensitively, then reports the frontmatter name.
      (expectedName === undefined || entry.name.toLowerCase() === expectedName.toLowerCase()),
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
    return [{ provider, value, level: classifySecurityLabel(value) }]
  })
  return findings.length === 0 ? [{ provider: 'Audit', value: 'no findings returned', level: 'none' }] : findings
}

// The pass grammar. A label passes only when the whole of it is a list of these items.
const SEVERITY = String.raw`(?:low|medium|high|critical)(?:[- ](?:severity|risk))?`
const NOUN = String.raw`(?:alerts?|issues?|findings?|vulnerabilit(?:y|ies)|problems?|threats?|malware)`
const FOUND = String.raw`(?: found| detected)?`
/** `no issues found`, `0 high-severity alerts`, `no known vulnerabilities`, `no criticals`, `critical: 0`. */
const ZERO_FINDINGS = String.raw`(?:(?:no|0|zero|none) (?:known )?(?:${SEVERITY} ${NOUN}|${SEVERITY}s?|${NOUN})${FOUND}|(?:${SEVERITY}(?: ${NOUN})?|${NOUN})${FOUND} ?: ?0)`
const PASS_ITEM = String.raw`(?:safe|clean|pass(?:ed)?|ok|secure|${ZERO_FINDINGS})`
/** `none` passes only as the whole label, never as a list item. */
const PASS_LABEL = new RegExp(String.raw`^(?:none${FOUND}|${PASS_ITEM}(?:(?: ?[,;]| and|\.) ${PASS_ITEM})*)$`)

/** Zero-finding phrases inside a label that is not a pass, removed before looking for problem words. */
const ZERO_FINDINGS_IN_TEXT = new RegExp(String.raw`\b${ZERO_FINDINGS}(?=$|[\s,;:]|\.\s)`, 'g')
/** Problem words, matched anywhere so that `no issuesmalicious` still counts. */
const PROBLEM = /malware|malicious|vulnerab|compromis|infected|un-?safe|insecure|suspicious|fail|trojan|backdoor|exploit|blocked|danger|high|critical/

const PASS_WORD = String.raw`(?:safe|clean|pass(?:ed|es|ing)?|ok|secure)`
const NEGATOR = String.raw`(?:not|never|no longer|neither|nor|cannot|without|hardly|barely|rarely|unlikely|(?:is|are|was|were|ai|do|does|did|wo|ca|could|would|should|has|have|had)n['’\`]?t)`
/** A negated pass word: `not at all safe`, `isnt safe`, `0 passed`, `0/5 passed`, `no safe`, `safe=false`, `safe? no`. */
const NEGATED_PASS = new RegExp(
  [
    String.raw`\b${NEGATOR}(?:[ -]\S+){0,3}?[ -]${PASS_WORD}\b`,
    String.raw`\b(?:0+%?|zero|no|none|nothing)(?: ?(?:of|/) ?\d+)?[ -]${PASS_WORD}\b`,
    String.raw`\b${PASS_WORD} ?[:=?] ?(?:0+|no|false|none)\b`,
    String.raw`\b${PASS_WORD} 0+ ?(?:of|/) ?\d`,
  ].join('|'),
)

/** Longer labels are warnings, so no pattern runs on unbounded input. */
const MAX_LABEL_LENGTH = 512

/**
 * A pass needs the whole label on the allowlist. Otherwise a problem word or a negated pass word
 * makes it an issue, and anything else is a warning.
 */
function classifySecurityLabel(value: string): SecurityLevel {
  if (value.length > MAX_LABEL_LENGTH) return 'warning'
  const label = trimTrailingFullStops(value.toLowerCase().replace(/\s+/g, ' ').trim())
  if (PASS_LABEL.test(label)) return 'pass'
  if (PROBLEM.test(label.replace(ZERO_FINDINGS_IN_TEXT, ' ')) || NEGATED_PASS.test(label)) return 'issue'
  return 'warning'
}

/** Drops trailing spaces, `.` and `!` with a loop, not a backtracking regex. A trailing `?` reads as doubt and stays. */
function trimTrailingFullStops(label: string): string {
  let end = label.length
  while (end > 0 && ' .!'.includes(label[end - 1]!)) end--
  return label.slice(0, end)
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

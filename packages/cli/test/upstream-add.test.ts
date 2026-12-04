import { describe, expect, it } from 'vitest'
import { parseUpstreamAddResults, securityFindings, selectInstalledResult } from '../src/upstream-add.ts'


/** True when text holds a C0/C1 control other than a newline. */
function hasControl(text: string): boolean {
  return [...text].some((character) => {
    const code = character.codePointAt(0)!
    return (code <= 0x1f && code !== 0x0a) || (code >= 0x7f && code <= 0x9f)
  })
}

describe('skills add JSON adapter', () => {
  it('accepts the released contract and ignores additive fields', () => {
    const parsed = parseUpstreamAddResults(JSON.stringify([
      {
        name: 'find-skills',
        status: 'installed',
        source: 'vercel-labs/skills',
        ref: 'main',
        security: { gen: 'safe', socket: '0 alerts', snyk: 'medium', details: 'https://skills.sh/example' },
        futureField: true,
      },
    ]))
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    const selected = selectInstalledResult(parsed.data, 'find-skills')
    expect(selected.ok).toBe(true)
    if (selected.ok) expect(selected.data.security?.snyk).toBe('medium')
  })

  it.each(['not json', '{}', '[{"status":"new-status"}]'])('rejects unsupported output: %s', (stdout) => {
    expect(parseUpstreamAddResults(stdout).ok).toBe(false)
  })

  it('preserves upstream failure and skip reasons', () => {
    const failed = selectInstalledResult([{ name: 'bad', status: 'failed', error: 'download failed' }])
    expect(failed.ok).toBe(false)
    if (!failed.ok) expect(failed.error.message).toContain('download failed')

    const skipped = selectInstalledResult([{ name: 'missing', status: 'skipped', reason: 'No matching skill found' }])
    expect(skipped.ok).toBe(false)
    if (!skipped.ok) expect(skipped.error.message).toContain('No matching skill found')
  })

  it('classifies passes, warnings, and issues without changing provider text', () => {
    expect(securityFindings({ gen: 'safe', socket: '2 alerts', snyk: 'high' })).toEqual([
      { provider: 'Gen', value: 'safe', level: 'pass' },
      { provider: 'Socket', value: '2 alerts', level: 'warning' },
      { provider: 'Snyk', value: 'high', level: 'issue' },
    ])
    expect(securityFindings(null)).toEqual([
      { provider: 'Audit', value: 'no findings returned', level: 'none' },
    ])
  })

  it.each([
    ['no high alerts', 'pass'],
    ['0 critical', 'pass'],
    ['no critical issues', 'pass'],
    ['No Alerts', 'pass'],
    ['0 alerts', 'pass'],
    ['none', 'pass'],
    ['critical: 0', 'pass'],
    ['0 critical, 0 high', 'pass'],
    ['high', 'issue'],
    ['critical: 2', 'issue'],
    ['0 low, 2 high', 'issue'],
    ['no high alerts, 1 medium', 'warning'],
    ['0 low 2 high', 'issue'],
    ['no critical but malicious', 'issue'],
    ['2 alerts', 'warning'],
    ['medium', 'warning'],
    ['safe', 'pass'],
    ['clean', 'pass'],
    ['passed', 'pass'],
    ['not safe', 'issue'],
    ['Not Clean', 'issue'],
    ['unsafe', 'issue'],
    ['not passed', 'warning'],
    ['not pass', 'warning'],
    ['not scanned', 'warning'],
    ["isn't safe", 'issue'],
    ['isn’t clean', 'issue'],
    ['safe but not verified', 'warning'],
    ['no alerts, not safe', 'issue'],
    ['zero findings', 'pass'],
    ['no high vulnerabilities', 'pass'],
    ['high alerts: 0', 'pass'],
    ['no high alerts. critical: 0', 'pass'],
    ['no high alerts: 0', 'pass'],
    ['no alerts - malicious code detected', 'issue'],
    ['no high alerts. critical vulnerability found', 'issue'],
    ['no high alerts: malicious', 'issue'],
    ['no high alerts (critical: two)', 'issue'],
    ['no high alerts\nmalicious', 'issue'],
    ['no scan available', 'warning'],
    ['no data', 'warning'],
    ['no audit performed', 'warning'],
    ['none available', 'warning'],
    ['no review', 'warning'],
    ['never safe', 'issue'],
    ['not really safe', 'issue'],
    ['no longer safe', 'issue'],
    ['never passed', 'warning'],
  ] as const)('classifies %j as %s', (value, level) => {
    expect(securityFindings({ snyk: value })).toEqual([{ provider: 'Snyk', value: value.replace('\n', ' '), level }])
  })

  it.each([
    'not safe',
    'unsafe',
    "isn't safe",
    'not clean',
    'not passed',
    'safe but not verified',
    'never safe',
    'not really safe',
    'no longer safe',
  ])(
    'never classifies the negated label %j as a pass',
    (value) => {
      expect(securityFindings({ gen: value })[0]?.level).not.toBe('pass')
    },
  )

  it.each([
    ['CSI colour', '\u001b[31mhigh\u001b[0m', 'high'],
    ['CSI cursor rewrite', 'safe\u001b[2K\u001b[1A', 'safe'],
    ['OSC title with BEL', '\u001b]0;pwned\u0007medium', 'medium'],
    ['OSC title with ST', '\u001b]0;pwned\u001b\\medium', 'medium'],
    ['OSC 8 hyperlink', '\u001b]8;;https://evil.example\u001b\\high\u001b]8;;\u001b\\', 'high'],
    ['bare CR', 'high\rsafe', 'highsafe'],
    ['bare BEL', 'safe\u0007', 'safe'],
    ['C1 CSI', '\u009b31mhigh', '31mhigh'],
    ['line break', 'safe\nhigh', 'safe high'],
  ])('removes terminal control from a value: %s', (_label, raw, value) => {
    const [finding] = securityFindings({ gen: raw })
    expect(finding?.value).toBe(value)
    expect(hasControl(finding?.value ?? '')).toBe(false)
  })
})

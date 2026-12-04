import { describe, expect, it } from 'vitest'
import { createUi, type Writer } from '../src/ui.ts'
import { renderSecuritySummary, renderUpstreamPanel } from '../src/upstream-output.ts'


/** True when text holds a C0/C1 control other than a newline. */
function hasControl(text: string): boolean {
  return [...text].some((character) => {
    const code = character.codePointAt(0)!
    return (code <= 0x1f && code !== 0x0a) || (code >= 0x7f && code <= 0x9f)
  })
}

function outputUi(): { ui: ReturnType<typeof createUi>; read(): string } {
  let output = ''
  const stdout: Writer = { write: (text) => (output += text) }
  return {
    ui: createUi({ json: false, yes: true, interactive: true, stdout }),
    read: () => output,
  }
}

describe('captured upstream output', () => {
  it('shows the last five lines in a box and names hidden lines', () => {
    const target = outputUi()
    renderUpstreamPanel(target.ui, 'demo', 'one\ntwo\nthree\nfour\nfive\nsix\nseven\n', false)
    expect(target.read()).toContain('skills CLI · demo')
    expect(target.read()).not.toContain('│ one')
    expect(target.read()).toContain('│ three')
    expect(target.read()).toContain('press e to expand')
    expect(target.read()).toContain('2 earlier lines hidden')
    expect(target.read()).not.toContain('│ …')
  })

  it('shows all captured lines after expansion', () => {
    const target = outputUi()
    renderUpstreamPanel(target.ui, 'demo', 'one\ntwo\nthree\nfour\nfive\nsix\n', true)
    expect(target.read()).toContain('│ one')
    expect(target.read()).not.toContain('earlier lines hidden')
  })

  it('aggregates passes and attributes warnings and issues to skills', () => {
    const target = outputUi()
    renderSecuritySummary(target.ui, [
      { skill: 'safe-skill', security: { gen: 'safe', socket: '0 alerts', snyk: 'no issues' } },
      { skill: 'review-skill', security: { gen: 'safe', socket: '2 alerts', snyk: 'high' } },
    ])
    expect(target.read()).toContain('Audit:')
    expect(target.read()).toContain('✓ 4 checks passed')
    expect(target.read()).toContain('! 1 warning')
    expect(target.read()).toContain('✗ 1 issue')
    expect(target.read()).toContain('review-skill — Socket: 2 alerts')
    expect(target.read()).toContain('review-skill — Snyk: high')
    expect(target.read()).not.toContain('safe-skill —')
  })

  it('treats missing upstream findings as an aggregated non-warning result', () => {
    const target = outputUi()
    renderSecuritySummary(target.ui, [
      { skill: 'one', security: null },
      { skill: 'two', security: null },
    ])
    expect(target.read()).toContain('Audit:')
    expect(target.read()).toContain('✓ no findings returned for 2 skills')
    expect(target.read()).not.toContain('warning')
    expect(target.read()).not.toContain('one — Audit')
  })

  it.each([
    ['CSI', { skill: '\u001b[2Kevil-skill', security: { snyk: '\u001b[32mhigh\u001b[0m' } }, 'evil-skill — Snyk: high'],
    ['OSC', { skill: 'evil-skill', security: { socket: '\u001b]0;owned\u0007\u001b]8;;https://x.example\u001b\\2 alerts' } }, 'evil-skill — Socket: 2 alerts'],
    ['bare CR and BEL', { skill: 'evil\r-skill', security: { gen: 'malicious\u0007\rsafe' } }, 'evil-skill — Gen: malicioussafe'],
  ])('removes %s sequences from skill and provider text', (_label, result, line) => {
    const target = outputUi()
    renderSecuritySummary(target.ui, [result])
    const output = target.read()
    expect(output).toContain(line)
    expect(output).not.toContain('owned')
    expect(hasControl(output)).toBe(false)
  })

  it('shows zero-count labels as passes and mixed counts as issues', () => {
    const target = outputUi()
    renderSecuritySummary(target.ui, [
      { skill: 'quiet', security: { gen: 'no high alerts', socket: '0 critical', snyk: 'no critical issues' } },
      { skill: 'mixed', security: { snyk: '0 low, 2 high' } },
    ])
    expect(target.read()).toContain('✓ 3 checks passed')
    expect(target.read()).toContain('✗ 1 issue')
    expect(target.read()).toContain('mixed — Snyk: 0 low, 2 high')
    expect(target.read()).not.toContain('quiet —')
  })
})

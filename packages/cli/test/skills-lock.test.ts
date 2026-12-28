import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { readSkillName } from '../src/frontmatter.ts'
import { dropSkillsLockEntries, SKILLS_LOCK_FILE } from '../src/skills-lock.ts'

const dirs: string[] = []
afterAll(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function project(): string {
  const cwd = mkdtempSync(join(tmpdir(), 'skill-set-lock-'))
  dirs.push(cwd)
  return cwd
}

describe('readSkillName', () => {
  it('reads plain, quoted and frontmatter-only names', () => {
    expect(readSkillName('---\nname: My Odd Skill\ndescription: x\n---\nBody')).toBe('My Odd Skill')
    expect(readSkillName('---\nname: "quoted name"\n---\nBody')).toBe('quoted name')
    expect(readSkillName("---\nname: 'single quoted'\n---\nBody")).toBe('single quoted')
  })

  it('returns undefined without frontmatter or a name', () => {
    expect(readSkillName('no frontmatter')).toBeUndefined()
    expect(readSkillName('---\ndescription: x\n---\nBody')).toBeUndefined()
    expect(readSkillName('---\nname:\n---\nBody')).toBeUndefined()
  })
})

describe('dropSkillsLockEntries', () => {
  it('removes the entry when called with the skill name instead of the folder name', () => {
    const cwd = project()
    const path = join(cwd, SKILLS_LOCK_FILE)
    writeFileSync(path, JSON.stringify({ version: 1, skills: { 'My Odd Skill': {}, keep: {} } }))

    const result = dropSkillsLockEntries(cwd, ['my-odd-skill', 'My Odd Skill'])

    expect(result.ok).toBe(true)
    const lock = JSON.parse(readFileSync(path, 'utf8')) as { skills: Record<string, unknown> }
    expect('My Odd Skill' in lock.skills).toBe(false)
    expect('keep' in lock.skills).toBe(true)
  })

  it('warns when the lock exists but cannot be updated', () => {
    const cwd = project()
    const path = join(cwd, SKILLS_LOCK_FILE)
    writeFileSync(path, JSON.stringify({ version: 1, skills: { gone: {} } }))
    chmodSync(path, 0o444)
    const warnings: string[] = []

    const result = dropSkillsLockEntries(cwd, ['gone'], (message) => warnings.push(message))
    chmodSync(path, 0o644)

    expect(result.ok).toBe(true)
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain(SKILLS_LOCK_FILE)
  })
})

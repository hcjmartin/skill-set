import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ErrorCodes, SkillSetError } from '../src/errors.ts'
import { setHash } from '../src/hash.ts'
import { createSetLock, parseSetLock, parseSkillsLock, serializeSetLock } from '../src/lock.ts'

// The spec lock fixtures deliberately use inert, non-owned names (e.g. "acme-skills") as pure
// name-pattern strings. Never copy them into tests that resolve or fetch — anything resolvable
// must use an owned namespace (hcjmartin/*, skill-set.md, flocker.md).
const lockFixturePath = join(
  import.meta.dirname,
  '../../../spec/draft/examples/lock/valid/minimal.skill-set.lock.json',
)
const lockFixture = readFileSync(lockFixturePath, 'utf8')

const HASH_A = 'a'.repeat(64)
const HASH_B = 'b'.repeat(64)

describe('parseSetLock', () => {
  it('accepts the spec fixture, including its filename', () => {
    const result = parseSetLock(lockFixture, { filename: 'minimal.skill-set.lock.json' })
    expect(result.ok, result.ok ? '' : result.error.message).toBe(true)
  })

  it('fails loudly on an unknown lock version, before shape validation', () => {
    const result = parseSetLock(JSON.stringify({ version: 2, whatever: true }))
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error.code).toBe(ErrorCodes.LOCK_VERSION)
      expect(result.error.hint).toContain('left untouched')
    }
  })

  it('rejects a lock whose setHash contradicts its own members', () => {
    const lock = createSetLock('demo', '1.0.0', {
      'a/b@c': { skill: 'c', computedHash: HASH_A },
    })
    const tampered = serializeSetLock({ ...lock, setHash: HASH_B })
    const result = parseSetLock(tampered)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe(ErrorCodes.INVALID_LOCK)
  })

  it('reports a non-object root as a shape error, not a version error', () => {
    const result = parseSetLock('[]')
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe(ErrorCodes.INVALID_LOCK)
  })

  it('names invalid members by position, never echoing locator keys', () => {
    // Locks can arrive as remote bytes (add's author-lock discovery), so keys must not echo.
    const result = parseSetLock(
      JSON.stringify({
        version: 1,
        name: 'demo',
        setVersion: '1.0.0',
        setHash: HASH_A,
        skills: { 'SECRET-LOCATOR-KEY': { skill: 'x', computedHash: 'not-hex' } },
      }),
    )
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error.message).not.toContain('SECRET-LOCATOR-KEY')
      expect(result.error.message).toContain('skills.0.computedHash')
    }
  })

  it('enforces name↔filename with the lock suffix', () => {
    const result = parseSetLock(lockFixture, { filename: 'other.skill-set.lock.json' })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe(ErrorCodes.INVALID_LOCK)
  })
})

describe('serializeSetLock — determinism (spec §5/§7)', () => {
  it('round-trips the spec fixture byte-for-byte', () => {
    const parsed = parseSetLock(lockFixture)
    expect(parsed.ok).toBe(true)
    if (parsed.ok) expect(serializeSetLock(parsed.data)).toBe(lockFixture)
  })

  it('serializes twice to identical bytes', () => {
    const lock = createSetLock('demo', '1.0.0', {
      'x/y@z': { skill: 'z', computedHash: HASH_A, sourceType: 'github', ref: 'v1' },
    })
    expect(serializeSetLock(lock)).toBe(serializeSetLock(lock))
  })

  it('sorts member keys by UTF-8 byte order regardless of insertion order', () => {
    const forward = createSetLock('demo', '1.0.0', {
      'a/first@one': { skill: 'one', computedHash: HASH_A },
      'b/second@two': { skill: 'two', computedHash: HASH_B },
    })
    const reversed = createSetLock('demo', '1.0.0', {
      'b/second@two': { skill: 'two', computedHash: HASH_B },
      'a/first@one': { skill: 'one', computedHash: HASH_A },
    })
    expect(serializeSetLock(forward)).toBe(serializeSetLock(reversed))
  })

  it('createSetLock rejects an empty member map (a zero-member lock is schema-invalid)', () => {
    expect(() => createSetLock('demo', '1.0.0', {})).toThrow(SkillSetError)
  })

  it('createSetLock computes the setHash from its members', () => {
    const lock = createSetLock('demo', '1.0.0', {
      'a/b@c': { skill: 'c', computedHash: HASH_A },
    })
    expect(lock.setHash).toBe(setHash({ 'a/b@c': HASH_A }))
    expect(parseSetLock(serializeSetLock(lock)).ok).toBe(true)
  })
})

describe('parseSkillsLock — upstream adapter', () => {
  const upstream = {
    version: 1,
    skills: {
      'find-skills': {
        source: 'vercel-labs/agent-skills',
        ref: 'main',
        sourceType: 'github',
        skillPath: 'skills/find-skills/SKILL.md',
        computedHash: '781bd6d3f9b19f8c9af6b53d8d0e4876d0183841b565db34ca7092ffa412d111',
        futureField: 'tolerated',
      },
    },
    futureTopLevel: true,
  }

  it.each([1, 2])('reads version %i without losing entries, tolerating unknown fields', (version) => {
    const result = parseSkillsLock(JSON.stringify({ ...upstream, version }))
    expect(result.ok, result.ok ? '' : result.error.message).toBe(true)
    if (result.ok) {
      expect(result.data.version).toBe(version)
      expect(Object.keys(result.data.skills)).toEqual(['find-skills'])
      expect(result.data.skills['find-skills']!.computedHash).toMatch(/^781bd6d3/)
    }
  })

  it('rejects a v1 entry missing required fields with a shape error, not a wipe', () => {
    const result = parseSkillsLock(JSON.stringify({ version: 1, skills: { x: { source: 'a' } } }))
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe(ErrorCodes.INVALID_LOCK)
  })

  it('reads a v2 lock written by skills 1.8+, including an entry migrated without a hash', () => {
    const v2 = {
      skills: {
        'find-skills': {
          commit: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
          computedHash: '781bd6d3f9b19f8c9af6b53d8d0e4876d0183841b565db34ca7092ffa412d111',
          skillPath: 'skills/find-skills/SKILL.md',
          source: 'vercel-labs/agent-skills',
          sourceType: 'github',
        },
        migrated: { computedHash: '', source: 'a/b', sourceType: 'github' },
      },
      version: 2,
    }
    const result = parseSkillsLock(JSON.stringify(v2))
    expect(result.ok, result.ok ? '' : result.error.message).toBe(true)
    if (!result.ok) return
    expect(result.data.version).toBe(2)
    expect(result.data.skills['find-skills']).toMatchObject({ source: 'vercel-labs/agent-skills', sourceType: 'github' })
    expect(result.data.skills.migrated!.computedHash).toBe('')
  })

  it('reads the needed fields of a newer version whose entries still carry them', () => {
    const result = parseSkillsLock(JSON.stringify({ ...upstream, version: 3 }))
    expect(result.ok, result.ok ? '' : result.error.message).toBe(true)
    if (!result.ok) return
    expect(result.data.version).toBe(3)
    expect(result.data.skills['find-skills']).toMatchObject({ source: 'vercel-labs/agent-skills', ref: 'main' })
  })

  it('fails a newer version naming the skill whose needed field is missing or reshaped', () => {
    const lock = { version: 3, skills: { ok: upstream.skills['find-skills'], 'odd-one': { source: { url: 'x' }, computedHash: 'h' } } }
    const result = parseSkillsLock(JSON.stringify(lock))
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.code).toBe(ErrorCodes.INVALID_LOCK)
    expect(result.error.message).toContain('"odd-one"')
    expect(result.error.data).toMatchObject({ version: 3, skill: 'odd-one', fields: ['source', 'sourceType'] })
    expect(result.error.hint).toContain('Update skill-set')
  })

  it('fails loudly on a missing or non-numeric version — never wipes', () => {
    for (const version of [undefined, '2', 0, 1.5]) {
      const result = parseSkillsLock(JSON.stringify({ ...upstream, version }))
      expect(result.ok).toBe(false)
      if (result.ok) continue
      expect(result.error.code).toBe(ErrorCodes.LOCK_VERSION)
      expect(result.error.hint).toContain('left untouched')
    }
  })
})

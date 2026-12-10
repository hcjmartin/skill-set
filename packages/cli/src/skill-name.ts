/**
 * Skill-name rules mirrored from the pinned upstream `skills` CLI. Upstream accepts any frontmatter
 * name; the spec name pattern does not bind member skills.
 */

/**
 * The folder a skill installs into under the skills dir: upstream `sanitizeName` (skills@1.7.0,
 * verbatim). Lower-cases, collapses each run of characters outside `[a-z0-9._]` to `-`, trims
 * leading/trailing `.` and `-`, and caps at 255. No Unicode normalisation: a name with no Latin
 * alphanumerics becomes `unnamed-skill`. The identity for every spec-conforming name.
 */
export function installedSkillName(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9._]+/g, '-')
      .replace(/^[.-]+|[.-]+$/g, '')
      .substring(0, 255) || 'unnamed-skill'
  )
}

/** Covers every value `installedSkillName` returns: what the set-lock `skill` field records. Path-safe. */
export const INSTALLED_NAME_PATTERN = /^[a-z0-9_][a-z0-9._-]*$/

/**
 * Upstream `isVersionPin` (skills@1.8.1+): in the `owner/repo@<x>` shorthand, a version-like `x`
 * or a full 40-character commit SHA is a ref, not a skill. Abbreviated SHAs are skill names.
 */
export function isVersionPin(value: string): boolean {
  return /^v?\d+(?:\.\d+)+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(value) || /^[0-9a-f]{40}$/i.test(value)
}

/** The skills-lock.json key for an installed folder: the exact key, else the first key installing there. */
export function findLockKey(keys: readonly string[], name: string): string | undefined {
  if (keys.includes(name)) return name
  const folder = installedSkillName(name)
  return keys.find((key) => installedSkillName(key) === folder)
}

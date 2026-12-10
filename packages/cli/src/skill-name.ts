/** Skill-name rules mirrored from the pinned upstream `skills` CLI, which accepts any frontmatter name. */

/** The folder a skill installs into: upstream `sanitizeName` (skills@1.7.0), copied verbatim. */
export function installedSkillName(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9._]+/g, '-')
      .replace(/^[.-]+|[.-]+$/g, '')
      .substring(0, 255) || 'unnamed-skill'
  )
}

/** Matches every folder name `installedSkillName` can return. */
export const INSTALLED_NAME_PATTERN = /^[a-z0-9_][a-z0-9._-]*$/

/** Upstream `isVersionPin` (skills@1.8.1+): a version or full commit SHA after `owner/repo@` is a ref, not a skill. */
export function isVersionPin(value: string): boolean {
  return /^v?\d+(?:\.\d+)+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(value) || /^[0-9a-f]{40}$/i.test(value)
}

/** The skills-lock.json key for an installed folder. */
export function findLockKey(keys: readonly string[], name: string): string | undefined {
  if (keys.includes(name)) return name
  const folder = installedSkillName(name)
  return keys.find((key) => installedSkillName(key) === folder)
}

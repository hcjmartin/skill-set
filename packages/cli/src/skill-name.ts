/** Skill-name rules mirrored from the pinned upstream `skills` CLI, which accepts any frontmatter name. */

/** The folder a skill installs into: upstream `sanitizeName` (skills@1.11.0), copied verbatim. */
export function installedSkillName(name: string): string {
  const normalized = name.toLowerCase().normalize('NFC')
  const sanitized = normalized.replace(/[^a-z0-9._]+/g, '-').replace(/^[.-]+|[.-]+$/g, '')
  if (/[a-z0-9]/.test(sanitized)) return sanitized.substring(0, 255)
  return nonAsciiName(normalized) || sanitized.substring(0, 255) || 'unnamed-skill'
}

/** Upstream `sanitizeNonAsciiName`: letters, marks and numbers in any script, cut to 255 UTF-8 bytes on a grapheme boundary. */
function nonAsciiName(normalized: string): string {
  const cleaned = normalized.replace(/[^\p{L}\p{M}\p{N}]+/gu, '-').replace(/(^|-)[\p{M}-]+/gu, '$1')
  let result = ''
  let bytes = 0
  for (const { segment } of new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(cleaned)) {
    bytes += Buffer.byteLength(segment)
    if (bytes > 255) break
    result += segment
  }
  return result.replace(/-+$/, '')
}

/** Matches every ASCII folder name `installedSkillName` can return; set-locks record only these. */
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

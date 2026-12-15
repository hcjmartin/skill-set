import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { ErrorCodes, SkillSetError } from './errors.ts'

/**
 * Where the pinned skills CLI looks for the user's YAML config (skills@1.11.0 loader): an explicit
 * SKILLS_CONFIG file, else the global config.yaml under XDG_CONFIG_HOME or ~/.config/skills, then the
 * project's skills.config.yaml. Each .yaml also has a .yml alias. SKILLS_NO_CONFIG=1|true turns all off.
 * Only used to decide whether asking upstream is worth a spawn; upstream itself reports the value.
 */
export interface UpstreamConfigFiles {
  global: string | undefined
  local: string | undefined
  file: string | undefined
}

/** The project config file names upstream reads from the project directory. */
export const PROJECT_CONFIG_FILES = ['skills.config.yaml', 'skills.config.yml'] as const

export function upstreamConfigFiles(cwd: string, env: NodeJS.ProcessEnv = process.env): UpstreamConfigFiles {
  const none = { global: undefined, local: undefined, file: undefined }
  const noConfig = env.SKILLS_NO_CONFIG?.trim().toLowerCase()
  if (noConfig === '1' || noConfig === 'true') return none
  const explicit = env.SKILLS_CONFIG?.trim()
  if (explicit) return { ...none, file: resolve(cwd, explicit) }
  const xdg = env.XDG_CONFIG_HOME?.trim()
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir()
  const globalDir = xdg ? join(xdg, 'skills') : join(home, '.config', 'skills')
  return { global: discover(join(globalDir, 'config')), local: discover(join(cwd, 'skills.config')), file: undefined }
}

function discover(stem: string): string | undefined {
  for (const ext of ['.yaml', '.yml']) if (existsSync(`${stem}${ext}`)) return `${stem}${ext}`
  return undefined
}

/** Changes whenever any config file upstream could read changes; undefined when none applies. */
export function configSignature(files: UpstreamConfigFiles): string | undefined {
  const paths = [files.file, files.global, files.local].filter((p): p is string => p !== undefined)
  if (paths.length === 0) return undefined
  return paths
    .map((p) => {
      try {
        const s = statSync(p)
        return `${p}:${s.size}:${s.mtimeMs}`
      } catch {
        return `${p}:missing`
      }
    })
    .join('\n')
}

/** Parses `skills config get lockfile --json`; the config layer that turned it off, if it did. */
export function lockfileOffSource(stdout: string): string | undefined {
  for (const line of stdout.split('\n').reverse()) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    try {
      const parsed = JSON.parse(trimmed) as { key?: unknown; value?: unknown; source?: unknown }
      if (parsed.key !== 'lockfile') continue
      return parsed.value === false ? (typeof parsed.source === 'string' ? parsed.source : 'unknown') : undefined
    } catch {
      continue
    }
  }
  return undefined
}

export function lockfileOffError(source: string, files: UpstreamConfigFiles): SkillSetError {
  const path = source === 'global' ? files.global : source === 'local' ? files.local : source === 'file' ? files.file : undefined
  const where = path === undefined ? 'your skills config' : tildify(path)
  return new SkillSetError(
    ErrorCodes.LOCKFILE_OFF,
    `Your skills config turns the lockfile off (lockfile: false in ${where}), so skill-set cannot keep skills-lock.json up to date. Stopped before changing any skills.`,
    {
      hint: `Remove the "lockfile: false" line from ${where}, or set it to true, then run the command again. To skip your skills config for one run, set SKILLS_NO_CONFIG=1. skill-set does not edit that file.`,
      data: { source, ...(path === undefined ? {} : { path }) },
    },
  )
}

function tildify(path: string): string {
  const home = homedir()
  return path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path
}

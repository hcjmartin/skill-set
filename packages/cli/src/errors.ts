export const ErrorCodes = {
  INVALID_JSON: 'ERR_SKILLSET_INVALID_JSON',
  INVALID_MANIFEST: 'ERR_SKILLSET_INVALID_MANIFEST',
  NAME_MISMATCH: 'ERR_SKILLSET_NAME_MISMATCH',
  DUPLICATE_MEMBER: 'ERR_SKILLSET_DUPLICATE_MEMBER',
  DUPLICATE_SET: 'ERR_SKILLSET_DUPLICATE_SET',
  SCHEMA_VERSION: 'ERR_SKILLSET_SCHEMA_VERSION',
  INVALID_LOCK: 'ERR_SKILLSET_INVALID_LOCK',
  LOCK_VERSION: 'ERR_SKILLSET_LOCK_VERSION',
  SPAWN_FAILED: 'ERR_SKILLSET_SPAWN_FAILED',
  RESOLVE_FAILED: 'ERR_SKILLSET_RESOLVE_FAILED',
  RESOLVE_AMBIGUOUS: 'ERR_SKILLSET_RESOLVE_AMBIGUOUS',
  RESOLVE_UNMATCHED: 'ERR_SKILLSET_RESOLVE_UNMATCHED',
  RESOLVE_NO_LOCK_ENTRY: 'ERR_SKILLSET_RESOLVE_NO_LOCK_ENTRY',
  RESOLVE_FOLDER_MISSING: 'ERR_SKILLSET_RESOLVE_FOLDER_MISSING',
  USAGE: 'ERR_SKILLSET_USAGE',
  DRIFT: 'ERR_SKILLSET_DRIFT',
  CONFLICT: 'ERR_SKILLSET_CONFLICT',
  SET_EXISTS: 'ERR_SKILLSET_SET_EXISTS',
  RESERVED_NAME: 'ERR_SKILLSET_RESERVED_NAME',
  SET_NOT_FOUND: 'ERR_SKILLSET_SET_NOT_FOUND',
  MEMBER_NOT_INSTALLED: 'ERR_SKILLSET_MEMBER_NOT_INSTALLED',
  FROZEN_NO_LOCK: 'ERR_SKILLSET_FROZEN_NO_LOCK',
  FETCH_FAILED: 'ERR_SKILLSET_FETCH_FAILED',
  RECEIPT_MISMATCH: 'ERR_SKILLSET_RECEIPT_MISMATCH',
  CONFIRM_REQUIRED: 'ERR_SKILLSET_CONFIRM_REQUIRED',
  INSTALL_FAILED: 'ERR_SKILLSET_INSTALL_FAILED',
  UPSTREAM_MISMATCH: 'ERR_SKILLSET_UPSTREAM_MISMATCH',
  INVALID_TRUST_STORE: 'ERR_SKILLSET_INVALID_TRUST_STORE',
  UNSHAREABLE_MEMBERS: 'ERR_SKILLSET_UNSHAREABLE_MEMBERS',
  LOCKFILE_OFF: 'ERR_SKILLSET_LOCKFILE_OFF',
  UNEXPECTED: 'ERR_SKILLSET_UNEXPECTED',
} as const

export type SkillSetErrorCode = (typeof ErrorCodes)[keyof typeof ErrorCodes]

// Consumers match on `code` (+ data shape), never `instanceof` — class identity breaks across bundled copies.
export class SkillSetError extends Error {
  readonly code: SkillSetErrorCode
  readonly hint: string | undefined
  readonly data: unknown

  constructor(
    code: SkillSetErrorCode,
    message: string,
    options?: { hint?: string; data?: unknown; cause?: unknown },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'SkillSetError'
    this.code = code
    this.hint = options?.hint
    this.data = options?.data
  }
}

export type Result<T> = { ok: true; data: T } | { ok: false; error: SkillSetError }

/** Keeps an ambiguous member's matching skills, and a project lock problem's fix, when several failures share one error. */
export function memberFailure(locator: string, error: SkillSetError) {
  const lockProblem = error.code === ErrorCodes.LOCK_VERSION || error.code === ErrorCodes.INVALID_LOCK
  return {
    locator,
    code: error.code,
    message: error.message,
    ...(error.code === ErrorCodes.RESOLVE_AMBIGUOUS ? { hint: error.hint, data: error.data } : {}),
    ...(lockProblem && error.hint !== undefined ? { hint: error.hint } : {}),
  }
}

export function memberFailureHint(failed: ReturnType<typeof memberFailure>[], fallback: string): string {
  return [...new Set(failed.map((failure) => failure.hint ?? fallback))].join('\n')
}

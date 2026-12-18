# @skill-set/cli

## 0.11.3

### Patch Changes

- cbf1d5b: `share`, and the check `add` runs on skills you already have, now use your project's `skills.config.yaml`. If that file turns the lockfile back on, they no longer stop because your global config turns it off.

  skill-set no longer stops you when you pass `--no-config` to `skills` after `--`. The stop message now mentions `SKILLS_NO_CONFIG=1` to skip your config for one run.

- cbf1d5b: skill-set now stops with a clear message when your project's `skills-lock.json` is newer than it supports. No skills or files are changed. Update skill-set to the latest release, then run the command again.
- b517281: Installs and removals now always stay in your project, even when your `skills` config sets `scope: global`. The project's `skills-lock.json` records the skills as before.

  If your `skills` config turns the lockfile off (`lockfile: false`), skill-set now stops before changing any skills and tells you which file to fix. It never edits that file.

- c2e40f5: `skill-set add` and `skill-set install` work again in projects where a current `npx skills` has written `skills-lock.json`. Before, every member failed with "skills-lock.json has version 2". skill-set now runs `skills@1.11.0`.

  `skills` upgrades an older version 1 lock to version 2 the first time it writes to it, and no skill is dropped from the lock. Once the lock is version 2, everyone on the project should update skill-set, because skill-set 0.11.2 and older cannot read it.

## 0.11.2

### Patch Changes

- 4a82f9e: Set members can now use any skill name the `skills` CLI accepts, such as `owner/repo@My_Helper` or `owner/repo@dotted.name`. Install, lock, verify, update and remove find these skills in the folder where `skills` installs them. A version or full commit SHA after `@`, such as `owner/repo@v2.0.1`, is now read as a git ref, as newer `skills` releases do. Locks that were valid before stay valid.
- d586e68: When a set member matches more than one skill, the error now names some of the matching skills, shows how to pick one in the manifest, and gives the command that lists them all. `--json` errors include the matching names too. Install, add and share now show the `skills` command they actually run.
- b24c5e1: The install security summary now removes terminal escape sequences and control characters from skill names, provider names, and security labels. The CLI also removes these sequences from captured `skills` output.

  Security label checks are now stricter. A label passes only when the whole label matches a safe or zero-findings value, such as `safe`, `passed`, `none`, or `no issues found`. Partial matches no longer pass. Labels that report a problem or negate a safe value (`not safe`) count as issues. Uncertain labels (`safe?`), labels longer than 512 characters, and all other labels count as warnings.

  `--json` output keeps the raw upstream `security` object unchanged.

## 0.11.1

### Patch Changes

- a5b97e2: Install set members from a well-known HTTPS domain, such as `https://proseify.xyz@anti-prose-slop`. The pinned `skills` CLI refuses `--json` for these sources, so the CLI now runs it without `--json` for a bare `https://<domain>` member and reads the installed skill and its hash from `skills-lock.json`. `lock`, `verify`, `update` and `remove` match an unnamed member to its lock entry by domain. These members have no upstream security summary. This is a stopgap until `skills` supports `--json` for well-known sources.

## 0.11.0

### Minor Changes

- cb8e89f: Add `skill-set report` to prefill a GitHub bug report. The CLI sends nothing: it prints the redacted body, then asks before opening the issue form in your browser. `--json` returns the URL and body with `consentRequired: true`, so an agent can file the report only after the user agrees.

  `--last` fills in the most recent failure from `$XDG_CACHE_HOME/skill-set/last-error.json`. This file is written only when a run fails, is redacted before it is written, and a failed write never affects the command. Redaction turns home and cwd paths into `~` and `.` and other absolute paths into `<path>`. It strips URLs to scheme and host, masks token-shaped values, emails, and the values of secret-named env vars, and leaves out file contents, git remotes, typed flag values, and args after `--`.

  Human output for unexpected, spawn, and install failures now ends with `To report this: skill-set report --last`. The `--json` contract is unchanged. `report --security` prints the private advisory link instead.

## 0.10.0

### Minor Changes

- e43f344: Trusted sources. `skill-set trust <source>` records a host, or a host and owner on GitHub, in a user-level `trusted-sources.json`; `add` then fetches from it without asking, and follows redirects to it. `trust --list` and `trust --remove <source>` manage the entries.

  The dry-run `trust` payload gains the state `trusted`, with `scope` naming the matched entry. The `ERR_SKILLSET_CONFIRM_REQUIRED` hint now also suggests the `trust` command. Nothing else about `add` changes for a user with no trust store: an unrecognised host is still confirmed before any fetch, dry run or not. A malformed store file fails `trust` and `add` from an unrecognised host with `ERR_SKILLSET_INVALID_TRUST_STORE`; `add` from a built-in provider warns and ignores it.

## 0.9.0

### Minor Changes

- 14dad56: `add --dry-run --json` returns a richer payload. Beside the existing `name`, `dryRun`, `wouldInstall` and `wouldVerify`, it now carries the manifest's `version`, `description`, `author` and `homepage` (each only when present), `members` (each locator split into `{ locator, source, skill?, ref? }`, in manifest order), `verification` (`{ hash?, authorLock?, plan }`, where `plan` is `hash`, `sidecar`, `both` or `none`) and `trust` (`{ state, host?, owner? }`, where `state` is `allowlisted`, `confirmed` or `local`, and `owner` is set for a GitHub host). Existing fields are unchanged. `ERR_SKILLSET_CONFIRM_REQUIRED` for an unrecognised host now includes `data.host`; when it is raised is unchanged. The human dry-run output says so when nothing would be verified. See `docs/embedding.md` for the payload.

## 0.8.0

### Minor Changes

- d5abe6c: Add `--progress`: live NDJSON progress events on stderr, one object per line, shaped `{"v":1,"at":"<ISO timestamp>","event":"<name>", ...fields}`. `add` and `install` report the manifest fetch, the author-lock check, each member's start, captured `skills` output, result or skip, verification, and the lock and page writes; `update` and `remove` report per-member results; every command ends with `done {ok, code?}` mirroring the `--json` envelope. stdout is untouched, so `--json --progress` still yields exactly one JSON object there, and without the flag nothing changes. Events are emitted through `ui.progress()`, a no-op unless the flag is set, and the event union is a zod schema in `src/progress.ts`. Chosen over streaming on stdout so existing `--json` consumers keep a single parseable document. See `docs/embedding.md` for the event list.

## 0.7.0

### Minor Changes

- d6253a0: Honour `SKILL_SET_UPSTREAM_SKILLS_BIN` to run a vendored `skills` CLI instead of `npx`. Set it to the `bin/cli.mjs` of an installed `skills` package; the nearest `package.json` must match the pinned name and version, otherwise `add` and `install` fail with `ERR_SKILLSET_UPSTREAM_MISMATCH` before anything is fetched, written or spawned. It runs under `process.execPath`, so an Electron-as-Node embedder's child inherits `ELECTRON_RUN_AS_NODE`. Unset, every invocation is unchanged. Upstream launch and checking now live on one `UpstreamSpec` (`skillsUpstream`), the shape a second upstream would implement.

## 0.6.0

### Minor Changes

- 2c14f02: Capture the structured output from `skills add --json`. Install summaries now aggregate passed security checks and attribute each warning or issue to its skill.

  Interactive installs show a compact view of the captured upstream output. Press `e` during an install to expand this view.

## 0.5.1

### Patch Changes

- 07a5dbe: `--version` prints just `skill-set/<version>`; the `(wraps skills@<pin>, pinned)` suffix is gone. The upstream pin still shows where it acts — every spawned invocation prints as `npx skills@<pin> …`.

## 0.5.0

### Minor Changes

- d7079fe: `add` accepts shorthand sources, expanded to the full manifest URL before anything is fetched: an https URL whose last path segment is a bare set name gains `/<segment>.skill-set.json` (any host), and a bare set name with no matching local file resolves against the skill-sets.md directory — `skill-set add hash-demo` fetches `https://skill-sets.md/sets/hash-demo/hash-demo.skill-set.json`. Both forms still carry a `#sha256=` pin and fetch the sidecar lock when published. Full URLs, local paths, and existing local files behave exactly as before.

## 0.4.1

### Patch Changes

- ef836b0: Hashing now delegates its canonical framing to `@skill-set/core`; the CLI keeps the filesystem adapter and a synchronous `node:crypto` digest. No behavior change — outputs are byte-identical, cross-checked in tests.
- Updated dependencies [ef836b0]
  - @skill-set/core@0.1.0

## 0.4.0

### Minor Changes

- 4a975e4: `remove` and `update` now plan before they mutate. `remove` prints the full removal plan (set artifacts, removable and kept skills, the upstream cleanup command) and collects both confirmations up front; accepted skill cleanup runs before the set definition is deleted, so a failed cleanup leaves the set installed for a retry. `update` prints the update plan and the upstream mutation boundary, and asks one confirmation before spawning; `--yes`, `--json`, and non-interactive runs are unaffected, and `--dry-run` now lists the members while spawning nothing.

### Patch Changes

- 8f11e5a: Harden `add` and `install` against untrusted and ambiguous inputs. Remote manifest free text in the `add` provenance summary renders as quoted, control-stripped, length-capped data (description 128 chars, author 64) — output only, fetched bytes untouched. Unnamed member locators are pre-probed with a no-write upstream `--list` before install: a source containing more than one skill fails early (`RESOLVE_AMBIGUOUS`) with nothing written to disk. Docs, schemas, and examples now correctly describe pins as `#<tag-or-branch>` — commit SHAs are not supported by the upstream resolver.

## 0.3.0

### Minor Changes

- 1e86eeb: `verify` now checks installed content against the set lock by default, everywhere — the previous `--frozen` semantics, with no CI/local divergence. With no set name it verifies every set in the project, with per-set results and an aggregate exit code (`3` if any set drifts). `--frozen` now means "require the lock": any targeted set without a lock exits `2`; `--no-frozen` is removed. When a set has no lock and `--frozen` is not given, verify falls back to a presence check and says explicitly that content was not verified. The delegated `npx skills check` staleness check is removed — verify never spawns the wrapped CLI; run `npx skills check` directly for per-skill staleness.

## 0.2.0

### Minor Changes

- 37eecd2: Add a branded one-line intro (`{skill-set} v<version> — <tagline>`) before commands in interactive TTY sessions. It prints to stderr so stdout stays pipeable, and is suppressed under `--json`, pipes, and CI. Also fixes terminal colors never being emitted on real TTYs (the injected-stream detection in `createUi` always tripped), and adds `Ui.accent()` — the brand accent `#ff5733` as truecolor, degrading to xterm-256 202 and then `redBright` by terminal depth.
- b0b7893: Reserve the `skill-sets` skill name and protect set definitions from upstream installs.

  Set definitions live at `.agents/skills/skill-sets/`, inside the skills directory. Installing any skill named `skill-sets` let the upstream CLI overwrite that directory wholesale — destroying every installed set definition and crashing `add` with a raw ENOENT. The first-party skill shipped under that very name; it is now published as `skill-set`.

  - Members naming the reserved skill (`…@skill-sets`) are refused before anything is fetched, spawned, or written (`ERR_SKILLSET_RESERVED_NAME`).
  - Unnamed members that _resolve_ to the reserved name are refused post-spawn, with the set-definitions directory restored byte-exact from a pre-spawn snapshot and the stray upstream lock entry dropped.
  - Every upstream spawn (install, update, remove) is bracketed by that snapshot/restore, with a notice when a restore fires.
  - Set-file writes create their parent directory first, so a vanished set dir surfaces as a structured error, never a raw ENOENT.
  - Spec §4 now documents the canonical sets directory and the reserved-name rule.

  Migrating an existing install of the old skill: delete the stray `SKILL.md` from `.agents/skills/skill-sets/` (keep the set folders), drop the `skill-sets` entry from `skills-lock.json`, then `npx skills add hcjmartin/skill-set@skill-set`. Do **not** run `npx skills remove skill-sets` — it removes the whole directory, set definitions included.

## 0.1.2

### Patch Changes

- d9e8cf6: Correct the example locator in the `init` usage hint (vercel-labs/skills@find-skills).

## 0.1.1

### Patch Changes

- ee76da7: Verify the automated release pipeline (OIDC trusted publishing with provenance)

## 0.1.0

### Minor Changes

- Initial release of the reference skill-set CLI: define, share, and install named, versioned sets of agent skills.

  - `init` — define a set from skill locators in a `<name>.skill-set.json` manifest
  - `install` — resolve and install a set's member skills via `npx skills`, skipping members the lock already satisfies
  - `add` — install a shared set from a URL, verified against its published lock
  - `lock` / `verify --frozen` — byte-exact content hashing of installed members with a rollup `setHash`, for CI verification
  - `share` — export a shareable manifest and lock (`share [<set>] [--manifest <path>] [--output <dir>]`)
  - `update` — re-resolve members and re-lock
  - `build` — generate per-set `SKILL-SET.md` discovery pages and the index
  - `remove` — remove a set, optionally pruning skills no other set uses
  - Global `--json`, `--yes`, and `--dry-run` flags on every command

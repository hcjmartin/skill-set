# @skill-set/cli

Define, share, and install named, versioned sets of agent skills. Ships a single `skill-set` bin, so `npx @skill-set/cli` runs it directly.

```sh
npx @skill-set/cli init frontend vercel-labs/agent-skills@web-design-guidelines anthropics/skills@frontend-design
npx @skill-set/cli install frontend
npx @skill-set/cli lock frontend
npx @skill-set/cli verify frontend --frozen
```

Bundling the CLI inside your own app? See the [developer docs](https://github.com/hcjmartin/skill-set/tree/main/docs).

Sets are declared in a `<name>.skill-set.json` manifest and shared as a URL to it (`skill-set add <https-url>`). Skill resolution and installation delegate to the pinned upstream [`skills`](https://github.com/vercel-labs/skills) CLI; sets, content-hash locks, verification, and sharing are what this adds.

Hit a CLI bug? `skill-set report --last` prints a redacted, prefilled GitHub issue for review and opens it only if you agree. The CLI sends nothing itself.

## Installing from remote hosts

The `add` command asks before retrieving skill-set manifests from an unknown remote host. 

Use `skill-set trust <host>` (or `<host>/<owner>` for GitHub sources) to trust a host.

Manage known hosts with `trust --list` and `trust --remove <source>`.

Full documentation, the format specification, and the source live at [github.com/hcjmartin/skill-set](https://github.com/hcjmartin/skill-set) and [skill-set.md](https://skill-set.md).



Not affiliated with the `skills`, `skillset`, `skillsets`, or `skills-set` npm packages.

MIT © [Harry Martin](https://github.com/hcjmartin)

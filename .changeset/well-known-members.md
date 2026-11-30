---
"@skill-set/cli": patch
---

Install set members from a well-known HTTPS domain, such as `https://proseify.xyz@anti-prose-slop`. The pinned `skills` CLI refuses `--json` for these sources, so the CLI now runs it without `--json` for a bare `https://<domain>` member and reads the installed skill and its hash from `skills-lock.json`. `lock`, `verify`, `update` and `remove` match an unnamed member to its lock entry by domain. These members have no upstream security summary. This is a stopgap until `skills` supports `--json` for well-known sources.

---
"@skill-set/cli": patch
---

Installs, updates and removals now always stay in your project, even when your `skills` config sets `scope: global`. The project's `skills-lock.json` records the skills as before.

If your `skills` config turns the lockfile off (`lockfile: false`), skill-set now stops before changing any skills and tells you which file to fix. It never edits that file.

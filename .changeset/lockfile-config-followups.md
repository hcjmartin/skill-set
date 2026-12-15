---
"@skill-set/cli": patch
---

`share`, and the check `add` runs on skills you already have, now use your project's `skills.config.yaml`. If that file turns the lockfile back on, they no longer stop because your global config turns it off.

skill-set no longer stops you when you pass `--no-config` or `--no-lockfile` to `skills` after `--`. The stop message now mentions `SKILLS_NO_CONFIG=1` to skip your config for one run.

If `skills` changes a `skills-lock.json` newer than skill-set knows and skill-set cannot put it back, you now see a warning instead of nothing.

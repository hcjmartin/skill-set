---
'@skill-set/cli': patch
---

When `skills-lock.json` has a missing or invalid version, suggest restoring a known good copy or moving the file aside before reinstalling. Running `skills add` again with the same file can fail before it writes a new lock.

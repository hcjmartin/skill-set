---
"@skill-set/cli": patch
---

`skill-set add` and `skill-set install` work again in projects where a current `npx skills` has written `skills-lock.json`. Before, every member failed with "skills-lock.json has version 2". skill-set now runs `skills@1.11.0`.

Your lock keeps the version it already has. A version 1 lock stays version 1 through install, update and remove, so teammates on older releases can still read it.

If the lock is newer than skill-set knows, `install` shows one warning, installs the skills, and leaves the file unchanged. skill-set cannot track a member written without `@skill` after that, so `lock` and `verify` fail for it until you update skill-set. `update` and `remove` stop with a clear message, and change nothing.

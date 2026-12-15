---
"@skill-set/cli": patch
---

`skill-set add` and `skill-set install` work again in projects where a current `npx skills` has written `skills-lock.json`. Before, every member failed with "skills-lock.json has version 2". skill-set now runs `skills@1.11.0`.

`skills` upgrades an older version 1 lock to version 2 the first time it writes to it, and no skill is dropped from the lock. Once the lock is version 2, everyone on the project should update skill-set, because skill-set 0.11.2 and older cannot read it.

If the lock version is newer than skill-set knows, `install` warns once, installs, and leaves the file unchanged. A member without `@skill` cannot be tracked, so `lock` and `verify` fail for it until you update skill-set. `update` and `remove` stop and change nothing.

---
"@skill-set/cli": patch
---

Set members can now use any skill name the `skills` CLI accepts, such as `owner/repo@My_Helper` or `owner/repo@dotted.name`. Install, lock, verify, update and remove find these skills in the folder where `skills` installs them. A version or full commit SHA after `@`, such as `owner/repo@v2.0.1`, is now read as a git ref, as newer `skills` releases do. Locks that were valid before stay valid.

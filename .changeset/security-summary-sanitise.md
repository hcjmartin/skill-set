---
"@skill-set/cli": patch
---

The install security summary now removes terminal escape sequences and control characters from skill names, provider names, and security labels. The CLI also removes these sequences from captured `skills` output.

Security label checks are now stricter. A label passes only when the whole label matches a safe or zero-findings value, such as `safe`, `passed`, `none`, or `no issues found`. Partial matches no longer pass. Labels that report a problem or negate a safe value (`not safe`) count as issues. Uncertain labels (`safe?`), labels longer than 512 characters, and all other labels count as warnings.

`--json` output keeps the raw upstream `security` object unchanged.

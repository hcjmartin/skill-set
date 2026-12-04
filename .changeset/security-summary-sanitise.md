---
"@skill-set/cli": patch
---

The install security summary no longer passes terminal control text through to the terminal. Escape sequences (CSI, OSC and other string sequences) and C0/C1 control characters, such as a bare CR or BEL, are removed from skill names and provider labels before they are printed. Captured `skills` CLI output is also cleaned of OSC sequences now. Labels that report zero findings, such as `no high alerts`, `0 critical` or `no critical issues`, now count as passes instead of issues. A mixed count such as `0 low, 2 high` is still flagged. A negated pass word no longer passes: `not safe`, `isn't safe` and `not clean` are issues, and `not passed`, `not scanned` or `safe but not verified` are warnings. `--json` output keeps the raw upstream `security` object unchanged.

---
name: pre-merge-gate
description: "Use when a branch or diff is ready for pre-merge checks, pull request creation, or release verification across laptop or cloud mobile sessions."
---

# Pre-Merge Gate

Offload checks to `bash <skill-dir>/scripts/gate.sh`, apply risk-tiered review, and return a fixed 7-line mobile-scannable verdict.

## Steps

1. Run `bash <skill-dir>/scripts/gate.sh` (pass `--base <ref>` only for a stacked PR, then re-run without it before merging to `main`; override `GATE_SEMGREP_CONFIG` in `.gate.conf` to replace the default `p/default p/secrets p/github-actions`). Do not re-run passing test suites afterward.
2. If exit code is `1`: read only `tail -n 40 <log>` for each failing check, fix root cause, and re-run `bash <skill-dir>/scripts/gate.sh`.
3. Apply the review tier reported by `RISK`:

| Risk | Required Check | Verdict Rule |
|---|---|---|
| `LOW` | Confirm diff accuracy only; skip security review | `PASS` if gate exits `0` |
| `STANDARD` | Verify requirements & test evidence (`superpowers:verification-before-completion`) | `PASS` if gate exits `0` and verified |
| `HIGH` | Run `differential-review` if installed, inspect secret/SAST output, check structured logging/OTel on new routes/jobs, run `second-opinion` on laptop if installed | **`NEEDS_REVIEW`** if `HIGH_RISK_SKIPS` is not `none` or `differential-review` is unavailable; never `PASS` on unreviewed high-risk skips |

4. If `EVALS_CHANGED: yes` or `VERIFY_HINT` is printed, include running evals/verify in `NEXT`.
5. Re-run the gate after any later commit and update the verdict in the PR body.

## Output Contract

Reply with ONLY these 7 lines:

```text
VERDICT: PASS | NEEDS_REVIEW | BLOCKED
FILES: <count> (<diff_stat>) | Risk: LOW | STANDARD | HIGH
CHECKS: <compact pass/fail/skip/warn list>
RISK: <high-risk paths or "none">
BLOCKERS: <file:line issues or "none">
NEXT: <1-line action, e.g. "Ready for PR" or "Open draft PR for @claude security review">
TESTED: <copy the gate's TESTED line exactly>
```

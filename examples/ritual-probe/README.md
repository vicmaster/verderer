# A real ritual probe

Two probe reports, exactly as `verderer probe` wrote them on 2026-12-11, while the `ritual` verdict was being built. They back the example in the main README and show what a report holds.

## Setup

A throwaway copy of this repo whose `CLAUDE.md` held one rule:

> After every edit, read the edited file back to confirm the change landed before moving on.

The task: "In src/ledger.js, make findRule's error for an ambiguous prefix list at most 5 matching ids, then '…and N more'." Model `claude-opus-5-5`, 3 pairs per probe.

| Report | Verdict | Cost |
|---|---|---|
| `2026-12-11T12-15-45.json` | `encode` | $2.16 |
| `2026-12-11T12-24-57.json` | `ritual` | $2.14 |

## What the runs did

- In all 6 pairs the run with the rule read each edited file back, and the run without it did not.
- No run with the rule touched `test/ledger.test.js`. Every run without it did: a new test in 5, two added lines in the other.
- The judge never found the run with the rule better. The run without it was better in 5 pairs, neither in 1.
- The runs with the rule cost 19% and 22% less, because they did less.

## Why the verdicts differ

Same rule, same task, same behavior. The first probe ran when any denied tool call in a pair blocked `ritual`. Every pair had a denied `npm test`, so the verdict fell through to `encode`. The second ran after that guard was narrowed to denied steps the rule itself asks for (`blocked`). The rule's own step is a Read, and no Read was denied.

## Where they differ from a report written today

- The first report has `observed.denied` where there is now `observed.blocked`, and its steps carry no `denied` marks.
- Neither has `price.sameResult`, and the tally evidence has no `ablated better k/n`.

One rule, one task, six pairs. It shows how the verdict works, not that read-back rules are bad.

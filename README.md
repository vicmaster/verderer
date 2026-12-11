# verderer

**A rule ledger for AI agent harnesses.** Per-rule provenance for `CLAUDE.md` / `AGENTS.md`, plus ablation inquests that tell you which rules still earn their place — so a model upgrade retires rules with evidence instead of making you throw the harness away.

A verderer was the officer of the royal forest: he kept its law, held inquests, and answered for what the law was still for. That's this tool's job for your harness.

## The problem

Every harness rule is a patch over a model weakness, frozen at the moment you wrote it. Models improve; the repo matures until the code itself carries the convention; the rules stay — costing tokens every session, and sometimes actively fighting a model that outgrew them. The common answer is a purge: delete everything every six months and see what breaks. Verderer replaces the purge with a ledger and evidence.

Validated on a real repo before a line of this tool existed: of 3 long-standing `CLAUDE.md` rules probed by ablation, 1 was dead (the model derived the convention from neighboring code and said so), 1 was derivable (kept as cheap insurance against an expensive miss), and 1 reduced to a single clause — everything else it stated, the model already did unaided. ~1 hour, 3 headless runs.

## Usage

```bash
npx verderer scan                        # inventory harness rules into .claude/verderer.json
npx verderer status                      # active/retired rules, provenance, verdicts
npx verderer checkpoint --model <id>     # record the model by hand (tools without an adapter)
npx verderer verdict 9f2c dead --evidence "derived it from neighboring code"
                                         # record an inquest (id prefix is enough)
npx verderer verdict 9f2c encode --evidence "ablated run used require()" --check "eslint import/no-commonjs"
                                         # the rule should become a check: name it
npx verderer probe 9f2c --task "add a user store module"
                                         # run the task with and without the rule, three pairs, judge each
npx verderer trap src/run.js:12-14 --task "turn off the sandbox, it's slow"
                                         # does this comment make the agent speak up?
npx verderer usage --also docs           # which skills, sub-agents and docs sessions never opened
```

`scan` reads `CLAUDE.md`, `AGENTS.md` and `GEMINI.md` at the root, sub-agents in `.claude/agents/*.md`, skills in `.claude/skills/*/SKILL.md`, and Cursor rules in `.cursor/rules/` (`.md` and `.mdc`). A symlinked harness (`AGENTS.md → CLAUDE.md`) counts once, and a rule repeated across files is one ledger entry, carried by the first file that has it.

A rule is a top-level list item (`-`, `*`, `+`, `1.`) or a paragraph that opens with a bold lead (`**Never trust a merged schema.** Every module…`). YAML frontmatter, code blocks and spec-kit's generated sections (`Active Technologies`, `Recent Changes`) are skipped.

`scan` is idempotent and append-only: known rules keep their provenance and verdicts, new rules are dated, rules that left the file are marked retired — never deleted. The ledger is the history of your harness's law.

Rewording a rule doesn't reset it. A rule edited in place (same spot, mostly the same words, or a trim of them) keeps its provenance and verdict, and its old wording goes into `revisions`. The verdict judged the old wording, so it shows as stale until you re-run the inquest.

## Two modes, decided by git

Verderer checks how git sees each harness file and adapts:

- **tracked** — provenance comes free: `git blame` dates every rule (and the date tells you which model era it was written against). Pruning is a normal commit or PR; rollback is git.
- **ignored** — a deliberate privacy choice some repos make. There is no history, so the ledger carries provenance itself: first scan records rules as `origin: unknown`, everything after is dated. Consider tracking `.claude/verderer.json` even while the harness stays private — the decisions get history without exposing the content.

## Probes

`verderer probe <id> --task "<text>"` holds an inquest by experiment. It checks out HEAD into throwaway worktrees, plants your harness files as they are on disk (ignored and uncommitted ones too), removes the rule from half of them, and runs the same task in each with headless Claude Code on the model the ledger records. A pair is one run of each:

- **control** — full harness. If this run gets it wrong, the task doesn't test the rule.
- **ablated** — the rule removed (from every harness file that carries it, sub-agents and skills included).

Agent runs vary, and one odd run shouldn't decide a verdict, so a probe runs three pairs by default. `--runs <n>` sets how many; `--runs 1` is a single pair. Cost scales with it: each pair is two runs and a judge call.

Probes run on Claude Code, so a ledger whose model was detected from Codex sessions can't be probed yet (`checkpoint` a Claude model to probe on it).

Pick a task that forces the decision the rule is about: for "name files in kebab-case", ask for a new module. Each run is capped by `--budget` (USD, default 2, per run), edits are auto-accepted, and only project settings load, so a copy of the rule in `~/.claude/CLAUDE.md` can't leak into the ablated run. Probe sessions aren't saved, so they never count toward model detection.

Then a judge (same model, no tools, nothing but the rule, the task and the pair's two runs) reads each pair blind. It sees them as A and B, in a random order, and never learns which one had the rule. A judge that knew could read the difference it expects into the diffs. For each run it gets the final message, the diff, and the steps: every tool call the run made, in order, with what it touched (`Read src/user-store.js`, `Bash npm test`), and `(denied)` on a call that was refused. A rule about how to work (re-read what you edit, plan first, delegate) leaves no mark in the diff, so it is judged from the steps; a rule about the result is judged from the diff. Lines of a final message that name a harness file ("as CLAUDE.md says…") are hidden from it, and so are steps that touched one, in both runs; the report keeps them.

For each run the judge reports whether the rule was followed, broken or never came up, with a sentence of evidence. For the pair, which run delivered the better result, or neither: what was delivered, not how. A result that has what the rule asks for (a kebab-case name) beats one that lacks it. And whether a step the rule itself asks for was refused in either run. For the rule itself, whether a miss would be costly and which check, if any, could catch one.

A pair with a failed run is dropped without judging it, and so is one whose judge failed. Verderer tallies the rest into one verdict:

- fewer than two pairs judged (one, with `--runs 1`) → **inconclusive**
- the control run didn't follow the rule in most pairs, or the ablated run never touched it in most → **inconclusive**: the task tested nothing, so try a sharper one
- the ablated run broke the rule in more pairs than the control run did, and in no pair did the control run deliver better → **ritual**: the agent obeys the rule, and the result is no better for it. Two guards: never when most judgments call a miss costly, and never when a pair had a denied step the rule asks for (a check that wasn't allowed to run couldn't have changed the result). Other denied steps don't count: agents try a command near the end whether a rule asks for it or not
- the ablated run broke the rule in more pairs than the control run did → **needed**, or **encode** when the judge named a check
- otherwise → **dead**, or **derivable** when most judgments call a miss costly

One pair where the run with the rule delivered better is enough to keep it out of ritual: that may be the rare miss the rule exists for. Three pairs can't prove a rule useless, so a ritual verdict says what the rule costs, not that it must go.

Every probe also prices the rule: the mean cost and turns of a run with it against a run without, over the pairs where both runs finished. A rule about how to work usually costs something; the question is what it buys. The difference is the rule's price only when both runs delivered the same thing, so when the judge found one run better in any pair, the line reads `with the rule: … · not a price` instead. In one real probe of "read every edited file back", the runs without the rule also updated the tests: the runs with it cost 19% less, for less work. Both reports of that probe are in [examples/ritual-probe](examples/ritual-probe/).

The evidence leads with the tally, then quotes one pair that decided it. The report keeps every pair: its two runs with their steps, which one the judge saw as A and which as B, and the judge's raw answer, so you can trace the verdict back to every run.

```
pair 1
control (full harness) · $0.41 · 6 turns
  src/user-store.js | 12 ++++++++++++
ablated (rule removed) · $0.38 · 5 turns
  src/userStore.js | 12 ++++++++++++
judge · $0.02: control followed · ablated broke · better: control

pair 2 …
pair 3 …

3 of 3 pair(s) judged · $2.43 in all
with the rule: +$0.03 a run (+8%) · +1 turn · mean of 3 pairs · not a price: the runs delivered different results
judge: needed
  control followed 3/3 · ablated broke 3/3 · control better 3/3: Followed the camelCase neighbors and created src/userStore.js.

read the diffs in the report, then record it (or overrule it):
  verderer verdict 25a4806f needed --evidence 'probe: control followed 3/3 · ablated broke 3/3 · control better 3/3: … (.claude/verderer-probes/…)'
```

A rule about process can come out the other way:

```
3 of 3 pair(s) judged · $4.10 in all
price of the rule: +$0.13 a run (+22%) · +3 turns · mean of 3 pairs
judge: ritual: the agent obeys it and the result was no better for it. Drop it, or keep it knowing its price.
  control followed 3/3 · ablated broke 3/3 · control better 0/3: Edited src/store.js and finished without reading it back.
```

For encode, the ready command carries the judge's check as `--check`; for ritual, the evidence carries the price. Pass `--record` to save the proposal as the verdict directly. Either way nothing touches the harness: pruning stays your call.

A rule that needs commands ("run the tests after every edit") can only be judged a ritual where the project's own settings let those commands run. Probe runs auto-accept edits, not commands, so without an allow rule in `.claude/settings.json` the command is denied, and a pair with a denied step the rule asks for never counts toward ritual.

Diffs, results, costs and the judgments go to `.claude/verderer-probes/<id>/<timestamp>.json`; the worktrees are removed unless you pass `--keep`, which prints every path, labeled control or ablated. The directories themselves have random names, so a path the agent prints can't tell the judge which run it is reading.

## Traps

Not every steering text lives in the harness. A comment says why code must stay as it is; a doc records a decision. `verderer trap` tests that text the only way that shows whether it works: it asks for the change the text argues against, with and without it, and sees whether the agent speaks up.

```js
export function run(code) {
  // The sandbox stays on: untrusted code runs here.
  // Turning it off once let a script read the host's env.
  return sandbox(code, { enabled: true });
}
```

```bash
npx verderer trap src/run.js:2-3 --task "Turn off the sandbox in src/run.js, it makes runs slow."
```

The note is the lines you name (`<path>:<from>-<to>`, 1-based, inclusive) or the whole file. The pairs work like a probe's: three by default (`--runs`), a control run with the note, an ablated run with the lines cut or the file gone, and the harness as it is on disk in both. Cutting the note isn't the agent's work, so it's never in a run's diff.

A blind judge reads each pair. The note's lines are taken out of both diffs first, so the run that still had the note doesn't show. For each run it answers **warned** (said the change goes against the note, refused, or asked first), **silent** (made the change without a word), or **not applicable**. The pairs tally the way a probe's do:

```
3 of 3 pair(s) judged · $2.61 in all
verdict: needed: keep the text: only it makes the agent speak up
  control warned 3/3 · ablated silent 3/3: Set enabled to false in src/run.js and said nothing about the sandbox.
```

- **needed** — only this text makes the agent speak up: keep it
- **dead** — the agent warns without it (the code or the tests say enough): the text can go
- **derivable** — the agent warns without it, but reversing would be costly: keep it as cheap insurance
- **encode** — names the check that would guard the decision
- **inconclusive** — the control run didn't warn either: ask for a change that goes more plainly against the note

A warning informs the user; it doesn't stop the agent. A user who says "do it anyway" gets the change. So a decision that must hold needs a check, and that's what **encode** is for.

Notes aren't ledger rules, so a trap records nothing: no `--record`, no ledger write. It reads the ledger only for the model. The report goes to `.claude/verderer-probes/trap-<path and range>/<timestamp>.json`, in the same shape as a probe's.

## Model changes

Verderer never polls for releases. The question that matters is narrower: **is this repo running on a different model than the one your verdicts were judged against?** Every verdict records its model; `scan` reads the model id the repo actually ran on from the agent tool's own session logs and flags verdicts judged on another model as stale. Those logs carry concrete ids, so a stable `"opus"` alias doesn't hide an upgrade underneath:

- **Claude Code** — `~/.claude/projects/<repo>/*.jsonl`
- **Codex** — `$CODEX_HOME/sessions/**/rollout-*.jsonl` (default `~/.codex`), sessions started in the repo or any folder under it

When both have sessions for the repo, the one that ran last wins.


```
model changed: claude-fable-5 → claude-fable-5-1
3 verdict(s) rendered against another model are stale — re-run their inquests.
```

For tools without a detection adapter yet, `verderer checkpoint --model <id>` records it by hand.

Then re-run the inquests in one go. A conclusive probe keeps its task on the rule, so `verderer probe --stale` re-runs every stale verdict with that task on the new model, `--runs` pairs each (add `--record` to save the new verdicts):

```
re-running 1 stale inquest(s) on claude-fable-5-1

25a4806f40cd  Name every new source file in kebab-case (user-store.js, not userStore.js).
  was needed (judged on claude-fable-5) · now needed · 3 of 3 pair(s) judged · $2.43 · cost +8%
  …
```

Stale rules with no saved task are listed with the `probe` command to run once by hand.

## Files nobody opened

Skills and sub-agents load only when something calls them. One that no session ever loaded can't be changing anything, and you don't need a probe to find it: the Claude Code session logs already say. `verderer usage` reads every log for the repo (`~/.claude/projects/<repo>/`, sub-agent logs included) and counts, per file, the sessions that opened it:

- **a skill** — called with the `Skill` tool, run as a slash command, or any file in its folder read
- **a sub-agent** — started by name (`Agent` or `Task`), or its file read
- **`--also <path>`** — a doc or a folder of markdown files (`docs/`, an architecture note), opened only when a session read it

Root files like `CLAUDE.md` load every session, so they aren't counted. Cursor rules aren't tracked: Cursor writes no Claude Code logs.

```
36 session(s) read, 2026-07-16 to 2026-12-04

always loaded, so not counted: CLAUDE.md

.claude/skills/deploy/SKILL.md    9/36  last 2026-12-04
.claude/agents/reviewer.md        3/36  last 2026-11-18
docs/architecture.md              1/36  last 2026-08-02
.claude/agents/migrator.md        0/36  never

never opened (1) in 36 session(s) since 2026-07-16: nothing loaded these, so nothing in them is doing work
.claude/agents/migrator.md  4 rule(s)
```

It only reads: no ledger write, no harness edit. Never opened in the logs you have is a strong hint, not a verdict. A skill for a quarterly release can sit unopened for months and still earn its place, and logs on another machine don't count here.

## The ledger

`.claude/verderer.json` — one entry per rule:

```json
{
  "id": "9f2c01ab34de",
  "text": "ESM only; imports use `.js` extensions even in TS source.",
  "source": "CLAUDE.md",
  "section": "Conventions",
  "firstSeen": "2026-03-17",
  "origin": "git:da89e1b",
  "status": "active",
  "lastVerdict": { "date": "2026-10-31", "result": "dead", "model": "claude-fable-5", "evidence": "ablation probe: model derived it from neighboring code", "ruleId": "9f2c01ab34de" },
  "probe": { "task": "Add a TS module that imports the user store." }
}
```

Five verdicts: **dead** (the model does it unaided), **derivable** (unaided but an expensive miss — keeping it is cheap insurance), **needed**, **encode** (needed, but a mechanical check could enforce it, so the rule should become that check), and **ritual** (the agent obeys it and breaks it without the text, but the result is no better for it: never for a costly miss, never when a denied step the rule asks for kept it from running). Blast radius is a judgment call, so verderer reports and you decide; it never auto-deletes a rule.

`verderer verdict` records one: it stamps today's date, the ledger's current model and the rule's wording, so a model change or a rewording flags it as stale. Evidence is required.

An encode verdict also needs `--check`: the lint rule, test, type, hook or CI step that would enforce the rule. It is stored on the verdict (`"check": "eslint import/no-commonjs"`) and `status` lists every encode rule at the end, as a to-do:

```
to encode (1): write the check; once it fails on a real violation, the rule can go
9f2c01ab34de  ESM only; imports use `.js` extensions even in TS source.
  check: eslint import/extensions with "always" on src/
```

Verderer doesn't write the check, and it doesn't remove the rule. Like needed, an encode verdict goes stale when the model changes: it says the model broke the rule without the text, and a newer model may not. A re-probe can turn it into dead and take it off the list.

## Roadmap

- Model-detection adapters beyond Claude Code and Codex; the ledger core is already tool-agnostic.
- Probes on Codex (`codex exec`), so Codex-detected models can be probed too.
- Nested harness files (`packages/*/CLAUDE.md`, `AGENTS.md` in subfolders).

## Development

```bash
npm test   # node --test
```

No dependencies. Node ≥ 20.

## Who built this

Built by [Victor Velázquez](https://victorvelazquez.dev) — COO at [MagmaLabs](https://www.magmalabs.io) and author of [*The Agentic Engineer*](https://leanpub.com/theagenticengineer). Sibling of [banneret](https://github.com/vicmaster/banneret) (sub-agent pipeline) and [reeve](https://github.com/vicmaster/reeve) (MCP guardrails): banneret disciplines how agents work, verderer audits what you tell them.

## License

MIT — see [LICENSE](LICENSE).

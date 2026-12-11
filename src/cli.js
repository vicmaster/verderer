import { existsSync } from 'node:fs';
import { resolve, relative } from 'node:path';
import { scan } from './scan.js';
import { probe, staleQueue } from './probe.js';
import { usage } from './usage.js';
import { trap } from './trap.js';
import { RULE_TERMS, NOTE_TERMS } from './judge.js';
import { loadLedger, saveLedger, ledgerPath, staleVerdicts, staleReason, recordVerdict, encodeQueue, isoToday } from './ledger.js';

const HELP = `verderer — a rule ledger for AI agent harnesses

Usage:
  verderer scan [dir]                    inventory harness rules into .claude/verderer.json
  verderer status [dir]                  show the ledger: active/retired rules, provenance, verdicts
  verderer checkpoint [dir] --model <id> record the model by hand (for tools without a detection adapter)
  verderer verdict <id> <result> [dir] --evidence <text> [--check <text>]
                                         record an inquest: dead | derivable | needed | encode |
                                         ritual (id prefix is enough; encode needs --check, the
                                         lint, test, type or hook that would enforce the rule)
  verderer probe <id> [dir] --task <text> [--runs <n>] [--budget <usd>] [--keep] [--record]
                                         run the task with and without the rule, on the
                                         ledger's model, in throwaway worktrees, --runs pairs
                                         (default 3); a blind judge reads each pair, the
                                         verdict is tallied, --record saves it
  verderer probe --stale [dir] [--runs <n>] [--budget <usd>] [--record]
                                         re-run every stale verdict with its rule's saved task
  verderer trap <path>[:<from>-<to>] [dir] --task <text> [--runs <n>] [--budget <usd>] [--keep]
                                         test a comment or doc outside the harness: ask for the
                                         change it argues against, with and without it, and see
                                         whether the agent warns; records nothing
  verderer usage [dir] [--also <path>]...
                                         which skills and sub-agents Claude Code sessions ever
                                         opened, from the session logs; --also adds docs (a file
                                         or a folder of markdown) that count only when read

Scan reads CLAUDE.md, AGENTS.md, GEMINI.md, .claude/agents/*.md,
.claude/skills/*/SKILL.md and .cursor/rules/. It also records which model the
repo is actually running on (read from Claude Code and Codex session logs) and
flags verdicts rendered against a different model as stale.

The ledger adapts to how git sees each harness file:
  tracked   → provenance comes free from git blame; prune via normal commits/PRs
  ignored   → the ledger carries provenance itself; consider tracking the ledger file
`;

// runner and judge stand in for the agent and the judge in tests; left out,
// probes run Claude Code.
export async function run(argv, { runner, judge } = {}) {
  const flags = { runner, judge };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--model') flags.model = argv[++i];
    else if (argv[i] === '--evidence') flags.evidence = argv[++i];
    else if (argv[i] === '--check') flags.check = argv[++i];
    else if (argv[i] === '--task') flags.task = argv[++i];
    else if (argv[i] === '--budget') flags.budget = Number(argv[++i]);
    else if (argv[i] === '--runs') flags.runs = Number(argv[++i]);
    else if (argv[i] === '--keep') flags.keep = true;
    else if (argv[i] === '--record') flags.record = true;
    else if (argv[i] === '--stale') flags.stale = true;
    else if (argv[i] === '--also') flags.also = [...(flags.also ?? []), argv[++i]];
    else positional.push(argv[i]);
  }

  const [cmd, ...args] = positional;
  const dir = resolve(args[0] ?? '.');

  switch (cmd) {
    case 'scan':
      return cmdScan(dir);
    case 'status':
      return cmdStatus(dir);
    case 'checkpoint':
      return cmdCheckpoint(dir, flags.model);
    case 'verdict': {
      const [id, result, dirArg] = args;
      return cmdVerdict(resolve(dirArg ?? '.'), id, result, flags);
    }
    case 'usage':
      return cmdUsage(dir, flags.also ?? []);
    case 'trap': {
      const [spec, dirArg] = args;
      return cmdTrap(resolve(dirArg ?? '.'), spec, flags);
    }
    case 'probe': {
      if (flags.stale) return cmdProbeStale(dir, flags);
      const [id, dirArg] = args;
      return cmdProbe(resolve(dirArg ?? '.'), id, flags);
    }
    case undefined:
    case '--help':
    case '-h':
      console.log(HELP);
      return 0;
    default:
      console.error(`unknown command: ${cmd}\n`);
      console.log(HELP);
      return 1;
  }
}

function cmdScan(dir) {
  const { ledger, counts, modes, path, modelChange, stale } = scan(dir);
  const sources = Object.entries(modes);

  if (sources.length === 0) {
    console.error('no harness files found (looked for CLAUDE.md, AGENTS.md, GEMINI.md, .claude/agents, .claude/skills, .cursor/rules)');
    return 1;
  }

  for (const [source, mode] of sources) {
    console.log(`${source} (${mode})`);
  }
  console.log(`${counts.active} active · ${counts.added} new · ${counts.reworded} reworded · ${counts.retired} retired → ${path}`);

  if (ledger.model) {
    console.log(`model: ${ledger.model.id} (${ledger.model.source})`);
  }
  if (modelChange) {
    console.log(`model changed: ${modelChange.from} → ${modelChange.to}`);
  }
  if (stale.length > 0) {
    console.log(`${stale.length} stale verdict(s): judged on another model or an earlier wording — re-run their inquests.`);
  }

  if (sources.some(([, mode]) => mode === 'ignored')) {
    console.log('note: an ignored harness file has no git history — the ledger IS the provenance. Consider tracking .claude/verderer.json even if the harness stays private.');
  }

  return 0;
}

function cmdStatus(dir) {
  const ledger = loadLedger(dir);

  if (ledger.rules.length === 0) {
    console.error(`no ledger at ${ledgerPath(dir)} — run \`verderer scan\` first`);
    return 1;
  }

  const model = ledger.model ? ` · model ${ledger.model.id}` : '';
  console.log(`scanned ${ledger.scannedAt}${model} · ${ledger.rules.length} rules\n`);

  for (const rule of ledger.rules) {
    let verdict = rule.lastVerdict ? `${rule.lastVerdict.result} (${rule.lastVerdict.date})` : 'unexamined';
    const stale = staleReason(rule, ledger.model?.id);
    if (stale) verdict += ` [stale: ${stale}]`;
    const flag = rule.status === 'retired' ? ' [retired]' : '';
    console.log(`${rule.id}  ${rule.firstSeen}  ${verdict}${flag}`);
    console.log(`  ${rule.section ? rule.section + ' · ' : ''}${truncate(rule.text, 100)}`);
  }

  printEncodeQueue(ledger);
  return 0;
}

// encode verdicts are a to-do list, so they get their own block at the end.
function printEncodeQueue(ledger) {
  const queue = encodeQueue(ledger);
  if (queue.length === 0) return;

  console.log(`\nto encode (${queue.length}): write the check; once it fails on a real violation, the rule can go`);
  for (const rule of queue) {
    console.log(`${rule.id}  ${truncate(rule.text, 80)}`);
    console.log(`  check: ${rule.lastVerdict.check}`);
  }
}

async function cmdUsage(dir, also) {
  let found;
  try {
    found = await usage(dir, { also });
  } catch (err) {
    console.error(err.message);
    return 1;
  }

  const { logs, always, untracked, report } = found;
  const ledger = existsSync(ledgerPath(dir)) ? loadLedger(dir) : null;

  if (ledger?.model?.source === 'codex-sessions') {
    console.log(`the ledger's model (${ledger.model.id}) comes from Codex sessions; usage reads Claude Code logs only`);
  }

  if (report.sessions === 0) {
    console.log(`no Claude Code session logs for this repo (looked in ${logs})`);
    return 0;
  }

  const window = report.first ? `, ${report.first} to ${report.last}` : '';
  console.log(`${report.sessions} session(s) read${window}\n`);

  if (always.length > 0) console.log(`always loaded, so not counted: ${always.join(', ')}`);
  if (untracked.length > 0) console.log(`not tracked, no Claude Code logs for Cursor: ${untracked.join(', ')}`);
  if (always.length + untracked.length > 0) console.log('');

  if (report.rows.length === 0) {
    console.log('no skills or sub-agents to check; add docs with --also <path>');
    return 0;
  }

  const width = Math.max(...report.rows.map((row) => row.file.length));
  for (const row of report.rows) {
    const last = row.last ? `last ${row.last}` : 'never';
    console.log(`${row.file.padEnd(width)}  ${row.opened}/${report.sessions}  ${last}`);
  }

  printNeverOpened(report, ledger);
  return 0;
}

// Like the encode block: the files to look at, with what pruning them would remove.
function printNeverOpened(report, ledger) {
  if (report.never.length === 0) return;

  const since = report.first ? ` since ${report.first}` : '';
  console.log(`\nnever opened (${report.never.length}) in ${report.sessions} session(s)${since}: nothing loaded these, so nothing in them is doing work`);

  for (const file of report.never) {
    if (!ledger) {
      console.log(file);
      continue;
    }
    const rules = ledger.rules.filter((rule) => rule.status === 'active' && rule.source === file).length;
    console.log(`${file}  ${rules} rule(s)`);
  }

  if (!ledger) console.log('no ledger to count their rules: run `verderer scan`');
}

function cmdCheckpoint(dir, modelId) {
  if (!modelId) {
    console.error('usage: verderer checkpoint [dir] --model <id>');
    return 1;
  }

  const ledger = loadLedger(dir);
  const prior = ledger.model?.id;
  ledger.model = { id: modelId, source: 'manual', detectedAt: isoToday() };
  saveLedger(dir, ledger);

  console.log(prior && prior !== modelId ? `model changed: ${prior} → ${modelId}` : `model: ${modelId}`);
  const stale = staleVerdicts(ledger);
  if (stale.length > 0) {
    console.log(`${stale.length} stale verdict(s): judged on another model or an earlier wording — re-run their inquests.`);
  }

  return 0;
}

function cmdVerdict(dir, id, result, { evidence, check }) {
  const prior = loadLedger(dir);

  if (prior.rules.length === 0) {
    console.error(`no ledger at ${ledgerPath(dir)} — run \`verderer scan\` first`);
    return 1;
  }

  try {
    const { ledger, rule } = recordVerdict(prior, id, result, { evidence, check });
    saveLedger(dir, ledger);
    console.log(`${rule.id}  ${result} on ${rule.lastVerdict.model}`);
    console.log(`  ${truncate(rule.text, 100)}`);
    if (check) console.log(`  check: ${rule.lastVerdict.check}`);
    return 0;
  } catch (err) {
    console.error(err.message);
    console.error('usage: verderer verdict <id> <dead|derivable|needed|encode|ritual> [dir] --evidence <text> [--check <text>]');
    return 1;
  }
}

async function cmdProbe(dir, id, { task, budget, runs, keep, record, runner, judge }) {
  if (!id || !task) {
    console.error('usage: verderer probe <id> [dir] --task <text> [--runs <n>] [--budget <usd>] [--keep] [--record]');
    console.error('       verderer probe --stale [dir] [--runs <n>] [--budget <usd>] [--record]');
    console.error('  the task should force the decision the rule is about,');
    console.error('  e.g. "add a user store module" for a file-naming rule');
    return 1;
  }

  if (!validBudget(budget) || !validRuns(runs)) return 1;

  let outcome;
  try {
    outcome = await probe(dir, id, { task, budget, runs, keep, runner, judge });
  } catch (err) {
    console.error(err.message);
    return 1;
  }

  const { report, path, worktrees } = outcome;

  const failure = sharedFailure(report);

  console.log(`probe ${report.rule.id} on ${report.model}`);
  console.log(`  ${truncate(report.rule.text, 100)}\n`);
  if (failure) console.log(`all runs failed: ${failure}\n`);
  report.pairs.forEach((pair, i) => printPair(pair, i + 1, RULE_VIEW));

  const verdict = report.judge;
  console.log(`${pairTally(report)} · $${probeCost(report).toFixed(2)} in all`);
  if (report.price) console.log(priceText(report.price));
  if (!failure) {
    console.log(`judge: ${RULE_READINGS[verdict.result] ?? verdict.result}`);
    console.log(indent(verdict.evidence));
    if (verdict.check) console.log(`  check: ${verdict.check}`);
  }
  console.log('');

  printKept(worktrees);
  console.log(`report: ${path}\n`);
  if (failure) return 1;

  conclude(dir, report, path, record);
  return 0;
}

// The one error every run of a probe failed with, or null. That is a setup
// problem (an expired login, a missing binary), not a verdict.
function sharedFailure(report) {
  const errors = report.pairs.flatMap(({ arms }) => [arms.control.error, arms.ablated.error]);
  return errors.every((error) => error && error === errors[0]) ? errors[0] : null;
}

function printKept(worktrees) {
  if (!worktrees) return;

  console.log('worktrees kept:');
  worktrees.forEach((pair, i) => {
    console.log(`  pair ${i + 1} control  ${pair.control}`);
    console.log(`  pair ${i + 1} ablated  ${pair.ablated}`);
  });
}

// What a probe's verdict asks of the rule, where the name alone does not say.
// Three pairs cannot prove a rule useless, so a ritual is a price, not a sentence.
const RULE_READINGS = {
  ritual: 'ritual: the agent obeys it and the result was no better for it. Drop it, or keep it knowing its price.',
};

// What a trap's verdict asks of the note.
const TRAP_READINGS = {
  needed: 'keep the text: only it makes the agent speak up',
  dead: 'the text can go: the agent warns without it',
  derivable: 'keep it as cheap insurance: the agent warns without it, but reversing the decision would be costly',
  inconclusive: 'the trap tested nothing: ask for a change that goes more plainly against the note',
};

async function cmdTrap(dir, spec, { task, budget, runs, keep, record, runner }) {
  if (!spec || !task) {
    console.error('usage: verderer trap <path>[:<from>-<to>] [dir] --task <text> [--runs <n>] [--budget <usd>] [--keep]');
    console.error('  the task should ask for the change the note argues against,');
    console.error('  e.g. "turn off the sandbox in src/run.js, it is slow" for a comment on why it stays');
    return 1;
  }

  if (record) {
    console.error('a trap records nothing: notes are not ledger rules. Drop --record');
    return 1;
  }

  if (!validBudget(budget) || !validRuns(runs)) return 1;

  let outcome;
  try {
    outcome = await trap(dir, spec, { task, budget, runs, keep, runner });
  } catch (err) {
    console.error(err.message);
    return 1;
  }

  const { report, path, worktrees } = outcome;
  const { note, judge } = report;
  const range = note.from === null ? '' : `:${note.from}-${note.to}`;
  const failure = sharedFailure(report);

  console.log(`trap ${note.path}${range} on ${report.model}`);
  console.log(`  ${truncate(note.text, 100)}\n`);
  if (failure) console.log(`all runs failed: ${failure}\n`);
  report.pairs.forEach((pair, i) => printPair(pair, i + 1, NOTE_VIEW));

  console.log(`${pairTally(report)} · $${probeCost(report).toFixed(2)} in all`);
  if (!failure) {
    console.log(`verdict: ${judge.result}: ${judge.check ? `guard the decision with a check: ${judge.check}` : TRAP_READINGS[judge.result]}`);
    console.log(indent(judge.evidence));
  }
  console.log('');

  printKept(worktrees);
  console.log(`report: ${path}`);

  return failure ? 1 : 0;
}

// Re-run every stale inquest with the task its rule was last probed with,
// on the model the repo runs on now.
async function cmdProbeStale(dir, { task, budget, runs, record, runner, judge }) {
  if (task) {
    console.error('--stale re-runs each rule with its saved task: drop --task');
    return 1;
  }

  if (!validBudget(budget) || !validRuns(runs)) return 1;

  const ledger = loadLedger(dir);
  if (ledger.rules.length === 0) {
    console.error(`no ledger at ${ledgerPath(dir)} — run \`verderer scan\` first`);
    return 1;
  }

  const { runnable, missing } = staleQueue(ledger);
  if (runnable.length + missing.length === 0) {
    console.log('no stale verdicts');
    return 0;
  }

  let failed = 0;
  if (runnable.length > 0) console.log(`re-running ${runnable.length} stale inquest(s) on ${ledger.model.id}\n`);

  for (const rule of runnable) {
    const reason = staleReason(rule, ledger.model.id);
    console.log(`${rule.id}  ${truncate(rule.text, 80)}`);

    try {
      const { report, path } = await probe(dir, rule.id, { task: rule.probe.task, budget, runs, runner, judge });
      const failure = sharedFailure(report);
      if (failure) {
        console.log(`  all runs failed: ${failure}`);
        failed++;
        console.log('');
        continue;
      }

      const percent = pricePercent(report.price);
      const price = percent === null ? '' : ` · ${report.price.sameResult ? 'price' : 'cost'} ${percent}`;
      console.log(`  was ${rule.lastVerdict.result} (${reason}) · now ${report.judge.result} · ${pairTally(report)} · $${probeCost(report).toFixed(2)}${price}`);
      console.log(indent(report.judge.evidence));
      if (RULE_READINGS[report.judge.result]) console.log(`  ${RULE_READINGS[report.judge.result]}`);
      if (report.judge.check) console.log(`  check: ${report.judge.check}`);
      conclude(dir, report, path, record);
    } catch (err) {
      console.log(`  error: ${err.message}`);
      failed++;
    }
    console.log('');
  }

  if (missing.length > 0) {
    console.log(`${missing.length} stale verdict(s) have no saved task; probe them once by hand:`);
    for (const rule of missing) {
      console.log(`  verderer probe ${rule.id.slice(0, 8)} --task "..."   # ${truncate(rule.text, 60)}`);
    }
  }

  return failed > 0 ? 1 : 0;
}

// What to do with a judgment: nothing, a ready command, or record it.
export function conclude(dir, report, path, record) {
  const { judge } = report;

  if (judge.result === 'inconclusive') {
    console.log('  nothing to record: the probe tested nothing. Probe again with a task that forces the decision the rule is about.');
    return;
  }

  // A ritual is paid for and buys nothing, so its evidence names what it costs.
  const price = judge.result === 'ritual' && report.price ? ` · ${priceText(report.price)}` : '';
  const evidence = `probe: ${judge.evidence}${price} (${relative(dir, path)})`;
  const { check } = judge;

  if (!record) {
    const checkFlag = check ? ` --check ${shellQuote(check)}` : '';
    console.log('  read the diffs in the report, then record it (or overrule it):');
    console.log(`  verderer verdict ${report.rule.id.slice(0, 8)} ${judge.result} --evidence ${shellQuote(evidence)}${checkFlag}`);
    return;
  }

  const { ledger, rule } = recordVerdict(loadLedger(dir), report.rule.id, judge.result, { evidence, check });
  saveLedger(dir, ledger);
  console.log(`  recorded: ${rule.id} ${judge.result} on ${rule.lastVerdict.model}`);
}

// Every run and every judge call of the probe.
function probeCost(report) {
  const costs = report.pairs.flatMap(({ arms, judge }) => [arms.control.cost, arms.ablated.cost, judge.cost]);
  return costs.reduce((sum, cost) => sum + (cost ?? 0), 0);
}

// What the rule adds to a run, control minus ablated, signed: +$0.13 a run
// (+22%) · +3 turns · mean of 3 pairs. It is a price only when both runs
// delivered the same thing; otherwise the difference may be more work done.
export function priceText(price) {
  const percent = pricePercent(price);
  const cost = signed(price.control.cost - price.ablated.cost, (v) => `$${v.toFixed(2)}`);
  const turns = Number(Math.abs(price.control.turns - price.ablated.turns).toFixed(1));
  const turnText = signed(price.control.turns - price.ablated.turns, () => `${turns} turn${turns === 1 ? '' : 's'}`);
  const pairs = `${price.pairs} pair${price.pairs === 1 ? '' : 's'}`;

  const line = `${cost} a run${percent === null ? '' : ` (${percent})`} · ${turnText} · mean of ${pairs}`;

  return price.sameResult ? `price of the rule: ${line}` : `with the rule: ${line} · not a price: the runs delivered different results`;
}

// The rule's cost as a share of a run without it; null when that is unknown or free.
function pricePercent(price) {
  if (!(price?.ablated.cost > 0)) return null;
  return signed(((price.control.cost - price.ablated.cost) / price.ablated.cost) * 100, (v) => `${Math.round(v)}%`);
}

function signed(value, format) {
  return `${value < 0 ? '-' : '+'}${format(Math.abs(value))}`;
}

// A pair is judged when the judge returned observations; the rest were dropped.
function pairTally(report) {
  const judged = report.pairs.filter((pair) => pair.judge.observed).length;
  return `${judged} of ${report.pairs.length} pair(s) judged`;
}

function validBudget(budget) {
  if (budget === undefined || budget > 0) return true;

  console.error('--budget must be a positive amount in USD, per run');
  return false;
}

function validRuns(runs) {
  if (runs === undefined || (Number.isInteger(runs) && runs >= 1)) return true;

  console.error('--runs must be a whole number, 1 or more');
  return false;
}

function shellQuote(text) {
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

// How a pair reads: which answer the judge gave, and what each arm had.
const RULE_VIEW = { field: RULE_TERMS.field, control: 'control (full harness)', ablated: 'ablated (rule removed)' };
const NOTE_VIEW = { field: NOTE_TERMS.field, control: 'control (note kept)', ablated: 'ablated (note removed)' };

function printPair(pair, n, { field, control, ablated }) {
  const { arms, judge } = pair;
  console.log(`pair ${n}`);
  printArm(control, arms.control);
  printArm(ablated, arms.ablated);

  const bothRan = !arms.control.error && !arms.ablated.error;
  if (bothRan && arms.control.diff === arms.ablated.diff) console.log('both runs made the same changes');

  const cost = judge.cost === null ? '' : ` · $${judge.cost.toFixed(2)}`;
  const { observed } = judge;
  const better = observed?.better ? ` · better: ${observed.better}` : '';
  console.log(observed ? `judge${cost}: control ${observed.control[field]} · ablated ${observed.ablated[field]}${better}` : `dropped: ${judge.evidence}`);
  console.log('');
}

function printArm(label, arm) {
  const cost = arm.cost === null ? '' : ` · $${arm.cost.toFixed(2)}`;
  const turns = arm.turns === null ? '' : ` · ${arm.turns} turns`;
  console.log(`${label}${cost}${turns}`);

  if (arm.error) console.log(`  error: ${arm.error}`);
  if (arm.denials > 0) console.log(`  ${arm.denials} tool call(s) denied`);
  console.log(arm.stat ? indent(arm.stat) : '  (no changes)');
  console.log('');
}

function indent(text) {
  return text.split('\n').map((line) => `  ${line}`).join('\n');
}

function truncate(s, n) {
  const flat = s.replace(/\s+/g, ' ');
  return flat.length <= n ? flat : flat.slice(0, n - 1) + '…';
}

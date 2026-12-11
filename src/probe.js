import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { headless } from './claude.js';
import { judgeRuns, tallyVerdict } from './judge.js';
import { parseRules } from './parse.js';
import { harnessFiles } from './scan.js';
import { repoPrefix, addWorktree, removeWorktree, worktreeChanges, snapshot } from './git.js';
import { loadLedger, saveLedger, findRule, setProbeTask, staleVerdicts } from './ledger.js';

// The harness without one rule: every line the rule spans goes, the rest of
// the file stays byte for byte. null when the rule is not in this file.
export function ablate(markdown, source, id) {
  const rule = parseRules(markdown, source).find((r) => r.id === id);
  if (!rule) return null;

  const lines = markdown.split('\n');
  lines.splice(rule.line - 1, rule.end - rule.line + 1);
  return lines.join('\n');
}

// An inquest by experiment: the same task in checkouts of HEAD, with the full
// harness (control) and without the rule (ablated), on the model the ledger
// records. Agent runs vary, so it runs several such pairs; a blind judge reads
// each pair and the verdict is tallied across them. Recording it is yours.
export async function probe(dir, prefix, { task, budget = 2, runs = 3, keep = false, runner = runAgent, judge = judgeRuns, now = new Date() } = {}) {
  if (!task) throw new Error('a probe needs --task: work that forces the decision the rule is about');
  checkRuns(runs);

  const ledger = loadLedger(dir);
  const model = ledgerModel(ledger);

  const rule = findRule(ledger, prefix);
  if (rule.status !== 'active') throw new Error(`rule ${rule.id} is retired`);

  const sub = repoPrefix(dir);
  if (sub === null) throw new Error('probe needs a git repository: each run gets its own worktree');

  const harness = harnessVersions(dir, rule.id);
  const subject = { id: rule.id, text: rule.text, source: rule.source };

  const { pairs, worktrees } = await runPairs(dir, {
    label: `probe-${rule.id}`,
    sub,
    runs,
    keep,
    plant: (arm, path) => plantFiles(join(path, sub), harness[arm]),
    planted: Object.keys(harness.control).map((source) => join(sub, source)),
    run: (cwd) => runner({ cwd, task, model, budget }),
    judge: (arms) => judge({ rule: subject, task, arms, model, budget, harness: Object.keys(harness.control) }),
  });

  const report = {
    rule: subject,
    task,
    model,
    date: now.toISOString(),
    runs,
    judge: { ...tallyVerdict(pairs.map((p) => p.judge)), cost: sumCosts(pairs.map((p) => p.judge.cost)) },
    price: rulePrice(pairs),
    pairs,
  };

  const path = saveReport(dir, rule.id, report, now);

  // Only a task that tested the rule is worth re-running when the verdict goes stale.
  if (report.judge.result !== 'inconclusive') {
    saveLedger(dir, setProbeTask(loadLedger(dir), rule.id, task));
  }

  return { report, path, worktrees };
}

export function checkRuns(runs) {
  if (!Number.isInteger(runs) || runs < 1) throw new Error('--runs must be a whole number, 1 or more');
}

// The model every run uses: the one the ledger records, on Claude Code.
export function ledgerModel(ledger) {
  if (ledger.rules.length === 0) throw new Error('no ledger — run `verderer scan` first');

  const model = ledger.model?.id;
  if (!model) throw new Error('no model recorded — run `verderer scan` or `verderer checkpoint --model <id>` first');
  if (ledger.model.source === 'codex-sessions') {
    throw new Error(`probes run on Claude Code, but ${model} comes from Codex sessions — \`verderer checkpoint --model <claude id>\` to probe on Claude`);
  }

  return model;
}

// N pairs of throwaway checkouts of HEAD: plant each arm, run the agent in
// each (all at once), judge each pair on its own. A run's diff is its work on
// top of what was planted, minus the planted harness. Worktrees are removed
// at the end unless kept. Each has a random name: a path the agent prints
// must not tell the judge which arm it ran in.
export async function runPairs(dir, { label, sub, runs, keep, plant, planted, run, judge }) {
  const root = mkdtempSync(join(tmpdir(), `verderer-${label}-`));
  const neutral = () => join(root, randomBytes(6).toString('hex'));
  const worktrees = Array.from({ length: runs }, () => ({ control: neutral(), ablated: neutral() }));
  const bases = new Map();

  // One control and one ablated run, then the judge on just those two.
  const runPair = async (paths) => {
    const results = await Promise.all(Object.values(paths).map((path) => run(join(path, sub))));
    const arms = Object.fromEntries(
      Object.entries(paths).map(([arm, path], i) => [arm, { ...results[i], ...worktreeChanges(path, planted, bases.get(path)) }]),
    );
    return { arms, judge: await judge(arms) };
  };

  try {
    for (const pair of worktrees) {
      for (const [arm, path] of Object.entries(pair)) {
        addWorktree(dir, path);
        plant(arm, path);
        bases.set(path, snapshot(path));
      }
    }

    return { pairs: await Promise.all(worktrees.map(runPair)), worktrees: keep ? worktrees : null };
  } finally {
    if (!keep) {
      for (const pair of worktrees) {
        for (const path of Object.values(pair)) removeWorktree(dir, path);
      }
      rmSync(root, { recursive: true, force: true });
    }
  }
}

export function plantFiles(root, files) {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
}

// null when nothing was paid for (no judge was called), so it reads as unknown, not free.
export function sumCosts(costs) {
  const known = costs.filter((cost) => cost !== null && cost !== undefined);
  return known.length === 0 ? null : known.reduce((sum, cost) => sum + cost, 0);
}

// What a run costs with the rule (control) and without it (ablated): the
// mean cost and turns of each arm, over the pairs where both runs finished
// with a known cost. null when no pair did. The difference is the rule's
// price only when both runs delivered the same thing: sameResult, when the
// judge found neither better in every one of those pairs it judged.
export function rulePrice(pairs) {
  const known = (arm) => !arm.error && Number.isFinite(arm.cost) && Number.isFinite(arm.turns);
  const priced = pairs.filter(({ arms }) => known(arms.control) && known(arms.ablated));
  if (priced.length === 0) return null;

  const mean = (arm, field) => priced.reduce((sum, { arms }) => sum + arms[arm][field], 0) / priced.length;
  const arm = (name) => ({ cost: mean(name, 'cost'), turns: mean(name, 'turns') });
  const verdicts = priced.map((p) => p.judge?.observed?.better).filter(Boolean);
  const sameResult = verdicts.length > 0 && verdicts.every((better) => better === 'neither');

  return { pairs: priced.length, control: arm('control'), ablated: arm('ablated'), sameResult };
}

// Stale verdicts split by whether a saved task can re-run their inquest.
export function staleQueue(ledger) {
  const stale = staleVerdicts(ledger);
  return {
    runnable: stale.filter((r) => r.probe?.task),
    missing: stale.filter((r) => !r.probe?.task),
  };
}

// Harness files as they are on disk now (ignored and uncommitted ones too),
// with and without the rule. A rule repeated in several files leaves all of
// them, or the ablated run would still read it.
function harnessVersions(dir, id) {
  const control = harnessOnDisk(dir);
  const ablated = Object.fromEntries(Object.entries(control).map(([source, text]) => [source, ablate(text, source, id) ?? text]));

  if (Object.keys(control).every((source) => control[source] === ablated[source])) {
    throw new Error(`rule ${id} is not in the harness files anymore — run \`verderer scan\``);
  }

  return { control, ablated };
}

// Harness files as they are on disk now, ignored and uncommitted ones too.
export function harnessOnDisk(dir) {
  return Object.fromEntries(harnessFiles(dir).map((source) => [source, readFileSync(join(dir, source), 'utf8')]));
}

export function saveReport(dir, name, report, now) {
  const stamp = now.toISOString().slice(0, 19).replace(/:/g, '-');
  const path = join(dir, '.claude', 'verderer-probes', name, `${stamp}.json`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(report, null, 2) + '\n');
  return path;
}

// The agent doing the task: edits are accepted, commands are not. Its tool
// calls are traced, so the judge can see how it worked.
export async function runAgent({ cwd, task, model, budget }) {
  const { structured, ...run } = await headless({ cwd, prompt: task, model, budget, trace: true, args: ['--permission-mode', 'acceptEdits'] });
  return run;
}

import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { headless } from './claude.js';
import { judgeRuns, tallyVerdict } from './judge.js';
import { parseRules } from './parse.js';
import { harnessFiles } from './scan.js';
import { repoPrefix, addWorktree, removeWorktree, worktreeChanges } from './git.js';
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
  if (!Number.isInteger(runs) || runs < 1) throw new Error('--runs must be a whole number, 1 or more');

  const ledger = loadLedger(dir);
  if (ledger.rules.length === 0) throw new Error('no ledger — run `verderer scan` first');

  const rule = findRule(ledger, prefix);
  if (rule.status !== 'active') throw new Error(`rule ${rule.id} is retired`);

  const model = ledger.model?.id;
  if (!model) throw new Error('no model recorded — run `verderer scan` or `verderer checkpoint --model <id>` first');
  if (ledger.model.source === 'codex-sessions') {
    throw new Error(`probes run on Claude Code, but ${model} comes from Codex sessions — \`verderer checkpoint --model <claude id>\` to probe on Claude`);
  }

  const sub = repoPrefix(dir);
  if (sub === null) throw new Error('probe needs a git repository: each run gets its own worktree');

  const harness = harnessVersions(dir, rule.id);
  const planted = Object.keys(harness.control).map((source) => join(sub, source));
  const root = mkdtempSync(join(tmpdir(), `verderer-probe-${rule.id}-`));
  const worktrees = Array.from({ length: runs }, (_, i) => ({
    control: join(root, String(i + 1), 'control'),
    ablated: join(root, String(i + 1), 'ablated'),
  }));
  const subject = { id: rule.id, text: rule.text, source: rule.source };

  // One control and one ablated run, then the judge on just those two.
  const runPair = async (paths) => {
    const results = await Promise.all(
      Object.values(paths).map((path) => runner({ cwd: join(path, sub), task, model, budget })),
    );
    const arms = Object.fromEntries(
      Object.entries(paths).map(([arm, path], i) => [arm, { ...results[i], ...worktreeChanges(path, planted) }]),
    );
    return { arms, judge: await judge({ rule: subject, task, arms, model, budget, harness: Object.keys(harness.control) }) };
  };

  try {
    for (const pair of worktrees) {
      for (const [arm, path] of Object.entries(pair)) {
        addWorktree(dir, path);
        for (const [source, text] of Object.entries(harness[arm])) {
          const file = join(path, sub, source);
          mkdirSync(dirname(file), { recursive: true });
          writeFileSync(file, text);
        }
      }
    }

    const pairs = await Promise.all(worktrees.map(runPair));

    const report = {
      rule: subject,
      task,
      model,
      date: now.toISOString(),
      runs,
      judge: { ...tallyVerdict(pairs.map((p) => p.judge)), cost: sumCosts(pairs.map((p) => p.judge.cost)) },
      pairs,
    };

    const path = saveReport(dir, report, now);

    // Only a task that tested the rule is worth re-running when the verdict goes stale.
    if (report.judge.result !== 'inconclusive') {
      saveLedger(dir, setProbeTask(loadLedger(dir), rule.id, task));
    }

    return { report, path, worktrees: keep ? worktrees : null };
  } finally {
    if (!keep) {
      for (const pair of worktrees) {
        for (const path of Object.values(pair)) removeWorktree(dir, path);
      }
      rmSync(root, { recursive: true, force: true });
    }
  }
}

// null when nothing was paid for (no judge was called), so it reads as unknown, not free.
function sumCosts(costs) {
  const known = costs.filter((cost) => cost !== null && cost !== undefined);
  return known.length === 0 ? null : known.reduce((sum, cost) => sum + cost, 0);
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
  const control = {};
  const ablated = {};

  for (const source of harnessFiles(dir)) {
    const text = readFileSync(join(dir, source), 'utf8');
    control[source] = text;
    ablated[source] = ablate(text, source, id) ?? text;
  }

  if (Object.keys(control).every((source) => control[source] === ablated[source])) {
    throw new Error(`rule ${id} is not in the harness files anymore — run \`verderer scan\``);
  }

  return { control, ablated };
}

function saveReport(dir, report, now) {
  const stamp = now.toISOString().slice(0, 19).replace(/:/g, '-');
  const path = join(dir, '.claude', 'verderer-probes', report.rule.id, `${stamp}.json`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(report, null, 2) + '\n');
  return path;
}

// The agent doing the task: edits are accepted, commands are not.
async function runAgent({ cwd, task, model, budget }) {
  const { structured, ...run } = await headless({ cwd, prompt: task, model, budget, args: ['--permission-mode', 'acceptEdits'] });
  return run;
}

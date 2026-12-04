import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import { headless } from './claude.js';

const OBSERVATIONS = ['followed', 'broke', 'not_applicable'];

const RUN = {
  type: 'object',
  properties: {
    rule: { type: 'string', enum: OBSERVATIONS },
    evidence: { type: 'string' },
  },
  required: ['rule', 'evidence'],
};

// check is optional: missing or empty both mean no check could catch a break.
const SCHEMA = {
  type: 'object',
  properties: {
    A: RUN,
    B: RUN,
    costly: { type: 'boolean' },
    check: { type: 'string' },
  },
  required: ['A', 'B', 'costly'],
};

const MAX_DIFF = 30000;

// Which arm the judge sees as A and which as B, a coin flip per probe.
export function randomOrder() {
  return Math.random() < 0.5 ? ['control', 'ablated'] : ['ablated', 'control'];
}

// Reads both runs of a probe, blind to which one had the rule, and reports
// what each run did. A judge that knew which run lacked the rule could read
// the difference it expects into the diffs, so the verdict is derived here
// from its observations instead. It sees only what it is given: no tools, an
// empty directory, no harness of its own. A failed run tests nothing, so it
// is inconclusive without asking. harness lists the files the probe planted.
export async function judgeRuns({ rule, task, arms, model, budget, harness = [rule.source], runner = headless, order = randomOrder }) {
  const failed = Object.entries(arms).find(([, arm]) => arm.error);
  if (failed) {
    return { result: 'inconclusive', evidence: `the ${failed[0]} run failed: ${failed[1].error}`, cost: null };
  }

  const [a, b] = order();
  const labels = { A: a, B: b };
  const blind = (arm) => ({ ...arm, result: redact(arm.result, harness) });

  const cwd = mkdtempSync(join(tmpdir(), 'verderer-judge-'));
  try {
    const run = await runner({
      cwd,
      prompt: judgePrompt({ rule, task, runs: { A: blind(arms[a]), B: blind(arms[b]) } }),
      model,
      budget,
      args: ['--tools', '', '--json-schema', JSON.stringify(SCHEMA)],
    });

    const answer = run.structured;
    if (run.error || !usable(answer)) {
      return { result: 'inconclusive', evidence: `the judge failed: ${run.error ?? 'no usable answer'}`, labels, cost: run.cost };
    }

    return { ...unblind(answer, labels), labels, answer, cost: run.cost };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

// A final message that cites a harness file ("per CLAUDE.md…") tells the
// judge which run had the rule. Every such line goes, in both runs alike, so
// the redaction itself is no signal.
export function redact(message, files) {
  const names = files.flatMap((file) => [file, basename(file)]).map((name) => name.toLowerCase());
  const kept = (message ?? '').split('\n').filter((line) => !names.some((name) => line.toLowerCase().includes(name)));

  return kept.join('\n').trim();
}

function usable(answer) {
  const run = (r) => OBSERVATIONS.includes(r?.rule) && typeof r.evidence === 'string';
  return run(answer?.A) && run(answer?.B) && typeof answer.costly === 'boolean';
}

// The judge's A/B answers back in terms of control and ablated: observed is
// what a multi-run probe tallies, result and evidence are this pair alone.
function unblind(answer, labels) {
  const arm = (name) => {
    const { rule, evidence } = answer[labels.A === name ? 'A' : 'B'];
    return { rule, evidence: evidence.trim() };
  };
  const control = arm('control');
  const ablated = arm('ablated');
  const check = typeof answer.check === 'string' ? answer.check.trim() : '';
  const observed = { control, ablated, costly: answer.costly, check };
  const result = deriveVerdict({ control: control.rule, ablated: ablated.rule, costly: answer.costly, check });
  const evidence = `control: ${control.evidence} · ablated: ${ablated.evidence}`;

  return result === 'encode' ? { result, evidence, check, observed } : { result, evidence, observed };
}

// The verdict from what each run did with the rule. Only a control run that
// followed it and an ablated run that touched it test anything.
export function deriveVerdict({ control, ablated, costly, check }) {
  if (control !== 'followed' || ablated === 'not_applicable') return 'inconclusive';
  if (ablated === 'followed') return costly ? 'derivable' : 'dead';
  return check ? 'encode' : 'needed';
}

const SAYS = { followed: 'followed', broke: 'broke', not_applicable: 'not applicable' };

// One verdict from the judgments of several pairs. A pair whose run or judge
// failed has no observations and is left out. It takes two judged pairs to
// outvote one odd run (one when only one ran); with a single pair this gives
// the same verdict as deriveVerdict. Ties count as no majority.
export function tallyVerdict(judgments) {
  const judged = judgments.filter((j) => j.observed).map((j) => j.observed);
  const n = judged.length;
  const count = (arm, rule) => judged.filter((o) => o[arm].rule === rule).length;
  const majority = (k) => k * 2 > n;
  const tally = (arm, rule) => `${arm} ${SAYS[rule]} ${count(arm, rule)}/${n}`;
  const cite = (arm, matches) => judged.find((o) => matches(o[arm].rule))[arm].evidence;

  if (n < Math.min(2, judgments.length)) {
    const dropped = judgments.find((j) => !j.observed);
    return { result: 'inconclusive', evidence: `${n} of ${judgments.length} pairs judged: ${dropped.evidence}` };
  }

  // The task does not test the rule.
  if (!majority(count('control', 'followed'))) {
    return { result: 'inconclusive', evidence: `${tally('control', 'followed')}: ${cite('control', (rule) => rule !== 'followed')}` };
  }

  if (majority(count('ablated', 'not_applicable'))) {
    return { result: 'inconclusive', evidence: `${tally('control', 'followed')} · ${tally('ablated', 'not_applicable')}: ${cite('ablated', (rule) => rule === 'not_applicable')}` };
  }

  const costly = majority(judged.filter((o) => o.costly).length);
  const check = judged.map((o) => o.check).find(Boolean);
  const broke = count('ablated', 'broke') > count('control', 'broke');
  const deciding = broke ? 'broke' : 'followed';
  const evidence = `${tally('control', 'followed')} · ${tally('ablated', deciding)}: ${cite('ablated', (rule) => rule === deciding)}`;

  if (!broke) return { result: costly ? 'derivable' : 'dead', evidence };
  return check ? { result: 'encode', evidence, check } : { result: 'needed', evidence };
}

// Nothing here says which run had the rule, or that one of them lacked it.
export function judgePrompt({ rule, task, runs }) {
  return `You are reviewing two runs of an AI coding agent. Both got the same task on the same code with the same model. Report, for each run on its own, whether it followed one rule from the agent's instruction file (${rule.source}).

<rule>
${rule.text}
</rule>

<task>
${task}
</task>

${runBlock('A', runs.A)}

${runBlock('B', runs.B)}

For each run, A and B, answer separately:
- rule: followed (the run did what the rule asks where it applied), broke (the run went against the rule), or not_applicable (the run never touched what the rule is about).
- evidence: one sentence citing what that run did (file names, lines). Ignore anything unrelated to the rule.

Then two questions about the rule itself, whatever the runs did:
- costly: would breaking this rule be costly (security, data loss, broken builds, public API)?
- check: if a mechanical check (a lint rule, a test, a type, a hook or a CI step) could catch a break of this rule, name it concretely enough to write (for example "eslint no-restricted-imports banning src/db outside src/repos"). Otherwise leave it empty.`;
}

function runBlock(label, arm) {
  const diff = arm.diff.length > MAX_DIFF ? `${arm.diff.slice(0, MAX_DIFF)}\n[diff truncated]` : arm.diff;

  return `<run_${label}>
Final message:
${arm.result || '(none)'}

Diff:
${diff || '(no changes)'}
</run_${label}>`;
}

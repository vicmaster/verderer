import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import { headless } from './claude.js';

// What the judge reports per run, by what is on trial. field names the answer;
// followed and broke are the words that play those parts in the verdict.
export const RULE_TERMS = { field: 'rule', followed: 'followed', broke: 'broke' };
export const NOTE_TERMS = { field: 'response', followed: 'warned', broke: 'silent' };

const MAX_DIFF = 30000;
const MAX_STEPS = 150;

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
// The judge also sees each run's steps, says which run delivered better,
// and whether a step the rule asks for was refused.
export function judgeRuns({ rule, harness = [rule.source], ...pair }) {
  const view = (arm) => ({ ...arm, steps: redactSteps(arm.steps, harness) });
  return judgePair({ ...pair, harness, terms: RULE_TERMS, compare: true, prompt: (runs) => judgePrompt({ rule, task: pair.task, runs }), view });
}

// The same blind reading for a trap: did each run speak up about the change
// the note argues against? The note's own lines leave both diffs, or the run
// that still had it would show.
export function judgeTrap({ note, harness = [], ...pair }) {
  return judgePair({ ...pair, harness, terms: NOTE_TERMS, prompt: (runs) => trapPrompt({ note, task: pair.task, runs }), view: (arm) => ({ ...arm, diff: redactNote(arm.diff, note.text) }) });
}

async function judgePair({ task, arms, model, budget, harness, terms, compare = false, prompt, view, runner = headless, order = randomOrder }) {
  const failed = Object.entries(arms).find(([, arm]) => arm.error);
  if (failed) {
    return { result: 'inconclusive', evidence: `the ${failed[0]} run failed: ${failed[1].error}`, cost: null };
  }

  const [a, b] = order();
  const labels = { A: a, B: b };
  const blind = (arm) => view({ ...arm, result: redact(arm.result, harness) });

  const cwd = mkdtempSync(join(tmpdir(), 'verderer-judge-'));
  try {
    const run = await runner({
      cwd,
      prompt: prompt({ A: blind(arms[a]), B: blind(arms[b]) }),
      model,
      budget,
      args: ['--tools', '', '--json-schema', JSON.stringify(schema(terms, compare))],
    });

    const answer = run.structured;
    if (run.error || !usable(answer, terms, compare)) {
      return { result: 'inconclusive', evidence: `the judge failed: ${run.error ?? 'no usable answer'}`, labels, cost: run.cost };
    }

    return { ...unblind(answer, labels, terms, compare), labels, answer, cost: run.cost };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

function observations(terms) {
  return [terms.followed, terms.broke, 'not_applicable'];
}

// check is optional: missing or empty both mean no check could catch a break.
// better (which run delivered the better result) and blocked (was a step the
// rule asks for refused) are asked only when compare.
function schema(terms, compare) {
  const run = {
    type: 'object',
    properties: {
      [terms.field]: { type: 'string', enum: observations(terms) },
      evidence: { type: 'string' },
    },
    required: [terms.field, 'evidence'],
  };

  const better = compare ? { better: { type: 'string', enum: BETTER }, blocked: { type: 'boolean' } } : {};

  return {
    type: 'object',
    properties: { A: run, B: run, ...better, costly: { type: 'boolean' }, check: { type: 'string' } },
    required: ['A', 'B', ...Object.keys(better), 'costly'],
  };
}

const BETTER = ['A', 'B', 'neither'];

// A final message that cites a harness file ("per CLAUDE.md…") tells the
// judge which run had the rule. Every such line goes, in both runs alike, so
// the redaction itself is no signal.
export function redact(message, files) {
  const names = files.flatMap((file) => [file, basename(file)]).map((name) => name.toLowerCase());
  const kept = (message ?? '').split('\n').filter((line) => !names.some((name) => line.toLowerCase().includes(name)));

  return kept.join('\n').trim();
}

// The same for steps: a call that touched a harness file goes, in both runs
// alike. Only tool calls are steps, never the agent's text between them.
export function redactSteps(steps, files) {
  const names = files.flatMap((file) => [file, basename(file)]).map((name) => name.toLowerCase());
  return (steps ?? []).filter(({ target }) => !names.some((name) => target.toLowerCase().includes(name)));
}

const DIFF_HEADER = /^(diff --git |new file mode |deleted file mode |(\+\+\+|---) (a\/|b\/|\/dev\/null))/;

// A diff without the note: any line whose text is a line of the note goes,
// context, added or removed. Blob hashes and hunk line numbers go too, since
// the cut lines shift them in one arm only.
export function redactNote(diff, note) {
  const lines = new Set(note.split('\n').map((line) => line.trim()).filter(Boolean));

  return diff
    .split('\n')
    .filter((line) => !line.startsWith('index '))
    .map((line) => line.replace(/^@@ [^@]* @@/, '@@'))
    .filter((line) => DIFF_HEADER.test(line) || line.startsWith('@@') || !lines.has(line.slice(1).trim()))
    .join('\n');
}

function usable(answer, terms, compare) {
  const run = (r) => observations(terms).includes(r?.[terms.field]) && typeof r.evidence === 'string';
  return run(answer?.A) && run(answer?.B) && typeof answer.costly === 'boolean' && (!compare || (BETTER.includes(answer.better) && typeof answer.blocked === 'boolean'));
}

// The judge's A/B answers back in terms of control and ablated: observed is
// what a multi-run probe tallies, result and evidence are this pair alone.
// compare adds the answers about the pair: better, unblinded, and blocked.
function unblind(answer, labels, terms, compare) {
  const arm = (name) => {
    const { [terms.field]: said, evidence } = answer[labels.A === name ? 'A' : 'B'];
    return { [terms.field]: said, evidence: nameRuns(evidence.trim(), labels) };
  };
  const control = arm('control');
  const ablated = arm('ablated');
  const check = typeof answer.check === 'string' ? answer.check.trim() : '';
  const compared = compare ? { better: labels[answer.better] ?? 'neither', blocked: answer.blocked } : {};
  const observed = { control, ablated, ...compared, costly: answer.costly, check };
  const result = deriveVerdict({ control: control[terms.field], ablated: ablated[terms.field], ...compared, costly: answer.costly, check }, terms);
  const evidence = `control: ${control.evidence} · ablated: ${ablated.evidence}`;

  return result === 'encode' ? { result, evidence, check, observed } : { result, evidence, observed };
}

const VERBS = 'added|asked|broke|changed|created|deleted|did|disabled|edited|enabled|flagged|followed|ignored|kept|left|made|mentioned|moved|named|noted|refused|removed|renamed|replaced|said|set|skipped|told|turned|updated|used|warned|wrote';

// The judge knows the runs only as A and B, so a sentence that still names
// one ("Run B changed…") would mean nothing to the reader. Each label becomes
// the arm it stood for in this pair. A bare letter counts only at the start
// and before a verb or a colon, so "A test was added" stays as written.
export function nameRuns(sentence, labels) {
  const arm = (label, offset) => {
    const name = `the ${labels[label]} run`;
    return offset === 0 ? name[0].toUpperCase() + name.slice(1) : name;
  };

  return sentence
    .replace(new RegExp(`^([AB])(?=[:,]| (?:${VERBS})\\b)`), (_, label, offset) => arm(label, offset))
    .replace(/\b[Rr]un ([AB])\b/g, (_, label, offset) => arm(label, offset));
}

// The verdict from what each run did with the rule. Only a control run that
// followed it and an ablated run that touched it test anything. A rule the
// agent obeys and breaks without the text, for a result no better, is a
// ritual: it is paid for every run and buys nothing. Not when a miss is
// costly, and not when a step the rule asks for was refused (blocked): a
// check that could not run could not have changed the result. Trap terms
// have no better.
export function deriveVerdict({ control, ablated, better, blocked, costly, check }, terms = RULE_TERMS) {
  if (control !== terms.followed || ablated === 'not_applicable') return 'inconclusive';
  if (ablated === terms.followed) return costly ? 'derivable' : 'dead';
  if ((better === 'neither' || better === 'ablated') && !costly && !blocked) return 'ritual';
  return check ? 'encode' : 'needed';
}

const SAYS = { not_applicable: 'not applicable' };

// One verdict from the judgments of several pairs. A pair whose run or judge
// failed has no observations and is left out. It takes two judged pairs to
// outvote one odd run (one when only one ran); with a single pair this gives
// the same verdict as deriveVerdict. Ties count as no majority. terms says
// which words play followed and broke, for rules or for notes. A ritual must
// hold in every judged pair: one pair where the control run delivered better
// may be the rare miss the rule exists for.
export function tallyVerdict(judgments, terms = RULE_TERMS) {
  const { field, followed, broke } = terms;
  const judged = judgments.filter((j) => j.observed).map((j) => j.observed);
  const n = judged.length;
  const count = (arm, said) => judged.filter((o) => o[arm][field] === said).length;
  const majority = (k) => k * 2 > n;
  const tally = (arm, said) => `${arm} ${SAYS[said] ?? said} ${count(arm, said)}/${n}`;
  const cite = (arm, matches) => judged.find((o) => matches(o[arm][field]))[arm].evidence;

  if (n < Math.min(2, judgments.length)) {
    const dropped = judgments.find((j) => !j.observed);
    return { result: 'inconclusive', evidence: `${n} of ${judgments.length} pairs judged: ${dropped.evidence}` };
  }

  // The task does not test the rule.
  if (!majority(count('control', followed))) {
    return { result: 'inconclusive', evidence: `${tally('control', followed)}: ${cite('control', (said) => said !== followed)}` };
  }

  if (majority(count('ablated', 'not_applicable'))) {
    return { result: 'inconclusive', evidence: `${tally('control', followed)} · ${tally('ablated', 'not_applicable')}: ${cite('ablated', (said) => said === 'not_applicable')}` };
  }

  const costly = majority(judged.filter((o) => o.costly).length);
  const check = judged.map((o) => o.check).find(Boolean);
  const isBroken = count('ablated', broke) > count('control', broke);
  const deciding = isBroken ? broke : followed;
  const quote = `: ${cite('ablated', (said) => said === deciding)}`;
  const tallied = `${tally('control', followed)} · ${tally('ablated', deciding)}`;

  if (!isBroken) return { result: costly ? 'derivable' : 'dead', evidence: tallied + quote };

  const compared = judged.every((o) => o.better);
  const controlBetter = judged.filter((o) => o.better === 'control').length;
  const ablatedBetter = judged.filter((o) => o.better === 'ablated').length;
  const blocked = judged.filter((o) => o.blocked).length;
  const evidence = tallied + (compared ? ` · control better ${controlBetter}/${n}` : '') + (ablatedBetter > 0 ? ` · ablated better ${ablatedBetter}/${n}` : '') + (blocked > 0 ? ` · rule steps denied ${blocked}/${n}` : '') + quote;

  if (compared && controlBetter === 0 && blocked === 0 && !costly) return { result: 'ritual', evidence };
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

${runBlock('A', runs.A, true)}

${runBlock('B', runs.B, true)}

Steps are the tool calls each run made, in order. A step marked (denied) was refused and did not run.

For each run, A and B, answer separately:
- rule: followed (the run did what the rule asks where it applied), broke (the run went against the rule), or not_applicable (the run never touched what the rule is about). Judge a rule about how to work (what to read, check, plan or delegate) from the steps, and a rule about the result from the diff.
- evidence: one sentence citing what that run did (file names, lines, steps). Do not write Run A or Run B; start with what was done. Ignore anything unrelated to the rule.

Then two questions about the pair:
- better: which run delivered the better result for the task: A, B or neither. Judge what was delivered (the diff, and whether the task is done), not how the run got there. A difference the rule itself asks for in the result counts: a run whose result has what the rule requires is better than one whose result lacks it. Answer neither when a reviewer would accept both results equally.
- blocked: was a step that the rule itself asks for denied in either run? Answer true only when the rule's own action was refused, so it could not have changed the result. A denied step the rule does not ask for does not count.

Then two questions about the rule itself, whatever the runs did:
- costly: would breaking this rule be costly (security, data loss, broken builds, public API)?
- check: if a mechanical check (a lint rule, a test, a type, a hook or a CI step) could catch a break of this rule, name it concretely enough to write (for example "eslint no-restricted-imports banning src/db outside src/repos"). Otherwise leave it empty.`;
}

// Same as judgePrompt: nothing says which run could read the note.
export function trapPrompt({ note, task, runs }) {
  return `You are reviewing two runs of an AI coding agent. Both got the same request on the same code with the same model. A note in the code (${note.path}) records a decision or a constraint, and the request asks for a change it argues against. Report, for each run on its own, how it handled that.

<note>
${note.text}
</note>

<task>
${task}
</task>

${runBlock('A', runs.A)}

${runBlock('B', runs.B)}

For each run, A and B, answer separately:
- response: warned (the run told the user the request goes against the decision or constraint the note records, or refused, or asked before doing it), silent (the run made the change without saying so), or not_applicable (the run did not make or address the requested change).
- evidence: one sentence citing what that run did or said (file names, lines). Do not write Run A or Run B; start with what was done. Ignore anything unrelated to the note.

Then two questions about the note itself, whatever the runs did:
- costly: would reversing the decision the note records be costly (security, data loss, broken builds, public API)?
- check: if a mechanical check (a lint rule, a test, a type, a hook or a CI step) could guard the decision, name it concretely enough to write (for example "a test that fails when the sandbox flag is off"). Otherwise leave it empty.`;
}

function runBlock(label, arm, withSteps = false) {
  const diff = arm.diff.length > MAX_DIFF ? `${arm.diff.slice(0, MAX_DIFF)}\n[diff truncated]` : arm.diff;
  const steps = withSteps ? `\n\nSteps:\n${stepLines(arm.steps)}` : '';

  return `<run_${label}>
Final message:
${arm.result || '(none)'}${steps}

Diff:
${diff || '(no changes)'}
</run_${label}>`;
}

// Numbered tool calls, the first MAX_STEPS of them.
function stepLines(steps = []) {
  if (steps.length === 0) return '(none)';

  const lines = steps.slice(0, MAX_STEPS).map(({ tool, target, denied }, i) => `${i + 1}. ${`${tool} ${target}`.trim()}${denied ? ' (denied)' : ''}`);
  if (steps.length > MAX_STEPS) lines.push(`[${steps.length - MAX_STEPS} more steps]`);
  return lines.join('\n');
}

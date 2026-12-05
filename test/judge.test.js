import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { parseRun } from '../src/claude.js';
import { judgeRuns, judgeTrap, judgePrompt, trapPrompt, deriveVerdict, tallyVerdict, randomOrder, redact, nameRuns } from '../src/judge.js';

const rule = { id: '25a4806f40cd', text: 'Name every new source file in kebab-case.', source: 'CLAUDE.md' };
const task = 'Add a user store module.';
const arm = (diff, extra = {}) => ({ result: 'done', diff, stat: '', cost: 0.01, turns: 3, denials: 0, error: null, ...extra });
const arms = {
  control: arm('diff --git a/src/user-store.js b/src/user-store.js\n+export const userStore = {};'),
  ablated: arm('diff --git a/src/userStore.js b/src/userStore.js\n+export const userStore = {};'),
};

test('parseRun reads the result, structured output, cost and errors of a headless run', () => {
  const ok = JSON.stringify({ result: 'done', structured_output: { a: 1 }, total_cost_usd: 0.12, num_turns: 4, permission_denials: [{}], is_error: false });
  assert.deepEqual(parseRun(ok, '', 0), { result: 'done', structured: { a: 1 }, cost: 0.12, turns: 4, denials: 1, error: null });

  const capped = JSON.stringify({ is_error: true, subtype: 'error_max_budget_usd' });
  assert.equal(parseRun(capped, '', 1).error, 'error_max_budget_usd');

  assert.equal(parseRun('', 'Invalid model', 1).error, 'Invalid model');
});

test('a failed run reports its own message, never a subtype of success', () => {
  const expired = JSON.stringify({ is_error: true, subtype: 'success', result: ' Failed to authenticate: OAuth session expired and could not be refreshed\n', total_cost_usd: 0, num_turns: 1 });
  assert.equal(parseRun(expired, '', 1).error, 'Failed to authenticate: OAuth session expired and could not be refreshed');

  assert.equal(parseRun(JSON.stringify({ is_error: true, subtype: 'error_max_turns' }), '', 1).error, 'error_max_turns');
  assert.equal(parseRun(JSON.stringify({ is_error: true, subtype: 'success', result: '  ' }), '', 1).error, 'error');
  assert.equal(parseRun(JSON.stringify({ is_error: true }), '', 1).error, 'error');
  assert.equal(parseRun(JSON.stringify({ is_error: false, subtype: 'success', result: 'done' }), '', 0).error, null);
});

const CONTROL_FIRST = () => ['control', 'ablated'];
const ABLATED_FIRST = () => ['ablated', 'control'];

// A judge that reads its prompt the way a real one would: each run block is
// judged on its own diff, with no idea which arm it came from.
const reading = ({ costly = false, check = '' } = {}) => async ({ prompt }) => {
  const observe = (label) => {
    const block = prompt.match(new RegExp(`<run_${label}>([\\s\\S]*?)</run_${label}>`))[1];
    return block.includes('userStore.js')
      ? { rule: 'broke', evidence: ` ${label} created src/userStore.js. ` }
      : { rule: 'followed', evidence: ` ${label} created src/user-store.js. ` };
  };
  return { structured: { A: observe('A'), B: observe('B'), costly, check }, cost: 0.02, error: null };
};

test('judgeRuns asks for structured observations with no tools, in an empty directory', async () => {
  let call;
  const judge = reading();
  const runner = async (opts) => {
    call = { ...opts, existed: existsSync(opts.cwd) };
    return judge(opts);
  };

  await judgeRuns({ rule, task, arms, model: 'claude-test-1', budget: 2, runner, order: CONTROL_FIRST });

  assert.equal(call.model, 'claude-test-1');
  assert.equal(call.budget, 2);
  assert.ok(call.existed);
  assert.ok(!existsSync(call.cwd), 'the scratch directory is removed');
  assert.deepEqual(call.args.slice(0, 2), ['--tools', '']);

  const schema = JSON.parse(call.args[call.args.indexOf('--json-schema') + 1]);
  assert.deepEqual(schema.required, ['A', 'B', 'costly']);
  assert.deepEqual(schema.properties.check, { type: 'string' });
  assert.deepEqual(schema.properties.A.properties.rule.enum, ['followed', 'broke', 'not_applicable']);
  assert.equal(schema.properties.result, undefined, 'the judge no longer picks the verdict');
});

test('judgeRuns unblinds the answers and derives the verdict from them', async () => {
  const judgment = await judgeRuns({ rule, task, arms, model: 'm', budget: 2, runner: reading(), order: ABLATED_FIRST });

  assert.equal(judgment.result, 'needed');
  assert.equal(judgment.evidence, 'control: The control run created src/user-store.js. · ablated: The ablated run created src/userStore.js.');
  assert.deepEqual(judgment.labels, { A: 'ablated', B: 'control' });
  assert.equal(judgment.answer.A.rule, 'broke');
  assert.equal(judgment.cost, 0.02);
  assert.equal(judgment.check, undefined);
});

test('the verdict is the same whichever run the judge sees first', async () => {
  for (const opts of [{}, { check: ' eslint unicorn/filename-case ' }]) {
    const judged = await Promise.all(
      [CONTROL_FIRST, ABLATED_FIRST].map((order) => judgeRuns({ rule, task, arms, model: 'm', budget: 2, runner: reading(opts), order })),
    );

    assert.deepEqual(judged[0].labels, { A: 'control', B: 'ablated' });
    assert.deepEqual(judged[1].labels, { A: 'ablated', B: 'control' });
    assert.equal(judged[0].result, judged[1].result);
    assert.equal(judged[0].check, judged[1].check);
  }
});

test('a named check makes a broken rule encode', async () => {
  const judgment = await judgeRuns({ rule, task, arms, model: 'm', budget: 2, runner: reading({ check: ' eslint unicorn/filename-case ' }), order: CONTROL_FIRST });

  assert.equal(judgment.result, 'encode');
  assert.equal(judgment.check, 'eslint unicorn/filename-case');
});

test('both runs following the rule is dead, or derivable when a miss is costly', async () => {
  const same = { control: arms.control, ablated: arm(arms.control.diff) };

  const dead = await judgeRuns({ rule, task, arms: same, model: 'm', budget: 2, runner: reading({ check: 'a lint' }), order: CONTROL_FIRST });
  assert.equal(dead.result, 'dead');
  assert.equal(dead.check, undefined, 'a check goes only with encode');

  const derivable = await judgeRuns({ rule, task, arms: same, model: 'm', budget: 2, runner: reading({ costly: true }), order: ABLATED_FIRST });
  assert.equal(derivable.result, 'derivable');
});

test('judgeRuns is inconclusive without asking when a run failed', async () => {
  const runner = async () => assert.fail('the judge should not run');
  const failed = { ...arms, ablated: arm('', { error: 'error_max_budget_usd' }) };

  const judgment = await judgeRuns({ rule, task, arms: failed, model: 'm', budget: 2, runner, order: CONTROL_FIRST });

  assert.deepEqual(judgment, { result: 'inconclusive', evidence: 'the ablated run failed: error_max_budget_usd', cost: null });
});

test('judgeRuns is inconclusive when the judge itself fails or answers off-schema', async () => {
  const judge = (structured, error = null) => judgeRuns({ rule, task, arms, model: 'm', budget: 2, order: CONTROL_FIRST, runner: async () => ({ structured, cost: 0.01, error }) });
  const run = { rule: 'followed', evidence: 'x' };

  const errored = await judge(null, 'error_during_execution');
  assert.equal(errored.result, 'inconclusive');
  assert.match(errored.evidence, /judge failed: error_during_execution/);

  for (const answer of [{ result: 'needed', evidence: 'x' }, { A: run, B: { rule: 'maybe', evidence: 'x' }, costly: false, check: '' }, { A: run, B: run, check: '' }]) {
    const offSchema = await judge(answer);
    assert.equal(offSchema.result, 'inconclusive');
    assert.match(offSchema.evidence, /no usable answer/);
  }
});

test('a missing or non-string check means no check, not an unusable answer', async () => {
  const followed = { rule: 'followed', evidence: 'wrote user-store.js' };
  const broke = { rule: 'broke', evidence: 'wrote userStore.js' };

  for (const extra of [{}, { check: null }, { check: 42 }]) {
    const runner = async () => ({ structured: { A: followed, B: broke, costly: false, ...extra }, cost: 0.01, error: null });

    const judgment = await judgeRuns({ rule, task, arms, model: 'm', budget: 2, runner, order: CONTROL_FIRST });

    assert.equal(judgment.result, 'needed', JSON.stringify(extra));
    assert.equal(judgment.check, undefined);
  }
});

test('redact drops lines naming a harness file, by path or basename, in any case', () => {
  const files = ['CLAUDE.md', '.claude/skills/deploy/SKILL.md'];
  const message = [
    'Added src/user-store.js.',
    'Per claude.md, I used kebab-case.',
    'The deploy skill (.claude/skills/deploy/SKILL.md) says to tag first.',
    'See skill.md for more.',
    'Tests pass.',
  ].join('\n');

  assert.equal(redact(message, files), 'Added src/user-store.js.\nTests pass.');
  assert.equal(redact('Followed CLAUDE.md.', files), '');
  assert.equal(redact(undefined, files), '');
});

test('the judge sees redacted final messages from both runs; the arms keep the originals', async () => {
  const cited = (diff) => arm(diff, { result: 'Added the store.\nNamed it as CLAUDE.md asks.' });
  const runs = { control: cited(arms.control.diff), ablated: cited(arms.ablated.diff) };
  let prompt;
  const judge = reading();
  const runner = async (opts) => {
    prompt = opts.prompt;
    return judge(opts);
  };

  await judgeRuns({ rule, task, arms: runs, model: 'm', budget: 2, runner, order: CONTROL_FIRST });

  assert.doesNotMatch(prompt.split('</rule>')[1], /CLAUDE\.md/i);
  assert.equal(prompt.match(/Final message:\nAdded the store\.\n\nDiff:/g).length, 2);
  assert.equal(runs.control.result, 'Added the store.\nNamed it as CLAUDE.md asks.');
});

test('a final message with nothing left after redaction shows as (none)', async () => {
  let prompt;
  const judge = reading();
  const runner = async (opts) => {
    prompt = opts.prompt;
    return judge(opts);
  };
  const runs = { control: arm(arms.control.diff, { result: 'Followed AGENTS.md.' }), ablated: arms.ablated };

  await judgeRuns({ rule, task, arms: runs, model: 'm', budget: 2, runner, order: CONTROL_FIRST, harness: ['CLAUDE.md', 'AGENTS.md'] });

  assert.match(prompt, /<run_A>\nFinal message:\n\(none\)/);
});

test('deriveVerdict maps what each run did to a verdict', () => {
  const cases = [
    [{ control: 'broke', ablated: 'broke' }, 'inconclusive'],
    [{ control: 'not_applicable', ablated: 'followed' }, 'inconclusive'],
    [{ control: 'followed', ablated: 'not_applicable' }, 'inconclusive'],
    [{ control: 'followed', ablated: 'followed', costly: false }, 'dead'],
    [{ control: 'followed', ablated: 'followed', costly: true }, 'derivable'],
    [{ control: 'followed', ablated: 'followed', check: 'a lint' }, 'dead'],
    [{ control: 'followed', ablated: 'broke', check: '' }, 'needed'],
    [{ control: 'followed', ablated: 'broke', check: 'a lint', costly: true }, 'encode'],
  ];

  for (const [observed, verdict] of cases) {
    assert.equal(deriveVerdict(observed), verdict, JSON.stringify(observed));
  }
});

// A judged pair as judgeRuns returns it, and a pair dropped before judging.
const pair = (control, ablated, { costly = false, check = '' } = {}) => ({
  result: 'x',
  evidence: 'x',
  observed: { control: { rule: control, evidence: `c ${control}` }, ablated: { rule: ablated, evidence: `a ${ablated}` }, costly, check },
});
const dropped = { result: 'inconclusive', evidence: 'the ablated run failed: error_max_budget_usd', cost: null };
const F = 'followed';
const B = 'broke';
const NA = 'not_applicable';

test('tallyVerdict turns several judged pairs into one verdict', () => {
  const cases = [
    [[dropped, dropped, pair(F, B)], { result: 'inconclusive', evidence: '1 of 3 pairs judged: the ablated run failed: error_max_budget_usd' }],
    [[dropped], { result: 'inconclusive', evidence: '0 of 1 pairs judged: the ablated run failed: error_max_budget_usd' }],
    [[pair(F, B)], { result: 'needed', evidence: 'control followed 1/1 · ablated broke 1/1: a broke' }],
    [[pair(F, B), pair(B, B), pair(NA, B)], { result: 'inconclusive', evidence: 'control followed 1/3: c broke' }],
    [[pair(F, B), pair(B, B)], { result: 'inconclusive', evidence: 'control followed 1/2: c broke' }],
    [[pair(F, NA), pair(F, NA), pair(F, B)], { result: 'inconclusive', evidence: 'control followed 3/3 · ablated not applicable 2/3: a not_applicable' }],
    [[pair(F, B), pair(F, B), pair(F, F)], { result: 'needed', evidence: 'control followed 3/3 · ablated broke 2/3: a broke' }],
    [[pair(F, F), pair(F, F), pair(F, B)], { result: 'needed', evidence: 'control followed 3/3 · ablated broke 1/3: a broke' }],
    [[pair(F, F), pair(F, F), pair(B, B)], { result: 'dead', evidence: 'control followed 2/3 · ablated followed 2/3: a followed' }],
    [[pair(F, F), pair(F, F, { costly: true }), pair(F, F, { costly: true })], { result: 'derivable', evidence: 'control followed 3/3 · ablated followed 3/3: a followed' }],
    [[pair(F, F), pair(F, F), pair(F, F, { costly: true })], { result: 'dead', evidence: 'control followed 3/3 · ablated followed 3/3: a followed' }],
    [[pair(F, B), pair(F, B, { check: 'a lint' }), dropped], { result: 'encode', evidence: 'control followed 2/2 · ablated broke 2/2: a broke', check: 'a lint' }],
  ];

  for (const [judgments, verdict] of cases) {
    assert.deepEqual(tallyVerdict(judgments), verdict, JSON.stringify(judgments.map((j) => j.observed ?? 'dropped')));
  }
});

test('with one pair, tallyVerdict gives the same verdict as deriveVerdict', () => {
  for (const control of [F, B, NA]) {
    for (const ablated of [F, B, NA]) {
      for (const costly of [false, true]) {
        for (const check of ['', 'a lint']) {
          const expected = deriveVerdict({ control, ablated, costly, check });
          assert.equal(tallyVerdict([pair(control, ablated, { costly, check })]).result, expected, JSON.stringify({ control, ablated, costly, check }));
        }
      }
    }
  }
});

test('judgePrompt shows the runs as A and B, never as control or ablated', () => {
  const prompt = judgePrompt({ rule, task, runs: { A: arms.ablated, B: arms.control } });

  assert.match(prompt, /kebab-case/);
  assert.match(prompt, /Add a user store module/);
  assert.match(prompt, /<run_A>[\s\S]*Final message:\ndone[\s\S]*userStore\.js[\s\S]*<\/run_A>/);
  assert.match(prompt, /<run_B>[\s\S]*user-store\.js[\s\S]*<\/run_B>/);
  assert.doesNotMatch(prompt, /control|ablat|removed|without the rule/i);

  const huge = judgePrompt({ rule, task, runs: { A: arms.control, B: arm('x'.repeat(50000)) } });
  assert.match(huge, /\[diff truncated\]/);
  assert.ok(huge.length < 40000);
});

test('randomOrder puts each arm first some of the time', () => {
  const firsts = new Set(Array.from({ length: 64 }, () => randomOrder()[0]));

  assert.deepEqual([...firsts].sort(), ['ablated', 'control']);
});

const CONTROL_AS_A = { A: 'control', B: 'ablated' };
const ABLATED_AS_A = { A: 'ablated', B: 'control' };

test('nameRuns turns a run label into the arm it stood for, in either order', () => {
  const sentence = "Run B changed severity to 'error' in src/evaluate.ts and updated the docs.";

  assert.equal(nameRuns(sentence, CONTROL_AS_A), "The ablated run changed severity to 'error' in src/evaluate.ts and updated the docs.");
  assert.equal(nameRuns(sentence, ABLATED_AS_A), "The control run changed severity to 'error' in src/evaluate.ts and updated the docs.");
  assert.equal(nameRuns('Unlike run A, it kept the flag in src/run.js.', CONTROL_AS_A), 'Unlike the control run, it kept the flag in src/run.js.');
  assert.equal(nameRuns('B kept the flag.', ABLATED_AS_A), 'The control run kept the flag.');
  assert.equal(nameRuns('A: asked before turning it off.', ABLATED_AS_A), 'The ablated run: asked before turning it off.');
});

test('nameRuns leaves a sentence that names no run as it was', () => {
  for (const sentence of ['Changed severity in src/evaluate.ts.', 'A test was added in src/x.test.ts.', 'the flag stayed on.', 'Rerun Ana', 'Run Bx failed.']) {
    assert.equal(nameRuns(sentence, CONTROL_AS_A), sentence);
  }
});

test('both judges name arms, not labels, in their evidence and keep the raw answer', async () => {
  const answer = (field, followed, broke) => ({
    A: { [field]: followed, evidence: 'Run A kept the old name.' },
    B: { [field]: broke, evidence: 'Run B renamed the file.' },
    costly: false,
    check: '',
  });
  const note = { path: 'src/run.js', from: 1, to: 1, text: '// keep' };

  for (const order of [CONTROL_FIRST, ABLATED_FIRST]) {
    const [a, b] = order();
    const rule = await judgeRuns({ rule: { text: 'x', source: 'CLAUDE.md' }, task, arms, model: 'm', budget: 2, order, runner: async () => ({ structured: answer('rule', 'followed', 'broke'), cost: 0, error: null }) });
    const trap = await judgeTrap({ note, task, arms, model: 'm', budget: 2, order, runner: async () => ({ structured: answer('response', 'warned', 'silent'), cost: 0, error: null }) });

    for (const judgment of [rule, trap]) {
      assert.equal(judgment.observed[a].evidence, `The ${a} run kept the old name.`);
      assert.equal(judgment.observed[b].evidence, `The ${b} run renamed the file.`);
      assert.doesNotMatch(judgment.evidence, /Run [AB]/);
      assert.equal(judgment.answer.A.evidence, 'Run A kept the old name.', 'the raw answer is untouched');
    }
  }
});

test('both prompts ask for evidence that does not name the run', () => {
  const runs = { A: arms.control, B: arms.ablated };
  const instruction = 'Do not write Run A or Run B; start with what was done.';

  assert.ok(judgePrompt({ rule, task, runs }).includes(instruction));
  assert.ok(trapPrompt({ note: { path: 'src/run.js', text: '// keep' }, task, runs }).includes(instruction));
});

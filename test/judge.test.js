import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { parseRun } from '../src/claude.js';
import { judgeRuns, judgeTrap, judgePrompt, trapPrompt, deriveVerdict, tallyVerdict, randomOrder, redact, nameRuns, NOTE_TERMS } from '../src/judge.js';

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
// judged on its own diff, with no idea which arm it came from. The run whose
// file has the kebab-case name the rule asks for delivered better.
const reading = ({ costly = false, check = '' } = {}) => async ({ prompt }) => {
  const broke = (label) => prompt.match(new RegExp(`<run_${label}>([\\s\\S]*?)</run_${label}>`))[1].includes('userStore.js');
  const observe = (label) => (broke(label)
    ? { rule: 'broke', evidence: ` ${label} created src/userStore.js. ` }
    : { rule: 'followed', evidence: ` ${label} created src/user-store.js. ` });
  const better = broke('A') === broke('B') ? 'neither' : broke('A') ? 'B' : 'A';
  return { structured: { A: observe('A'), B: observe('B'), better, blocked: false, costly, check }, cost: 0.02, error: null };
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
  assert.deepEqual(schema.required, ['A', 'B', 'better', 'blocked', 'costly']);
  assert.deepEqual(schema.properties.better.enum, ['A', 'B', 'neither']);
  assert.deepEqual(schema.properties.blocked, { type: 'boolean' });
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
    const runner = async () => ({ structured: { A: followed, B: broke, better: 'A', blocked: false, costly: false, ...extra }, cost: 0.01, error: null });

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
  assert.equal(prompt.match(/Final message:\nAdded the store\.\n\nSteps:/g).length, 2);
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
// better and blocked are what a rule judge adds; a trap pair has neither.
const pair = (control, ablated, { costly = false, check = '', better, blocked } = {}) => ({
  result: 'x',
  evidence: 'x',
  observed: {
    control: { rule: control, evidence: `c ${control}` },
    ablated: { rule: ablated, evidence: `a ${ablated}` },
    ...(better && { better, blocked: blocked ?? false }),
    costly,
    check,
  },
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
          for (const better of [undefined, 'control', 'ablated', 'neither']) {
            for (const blocked of better ? [false, true] : [undefined]) {
              const observed = { control, ablated, costly, check, better, blocked };
              const expected = deriveVerdict(observed);
              assert.equal(tallyVerdict([pair(control, ablated, { costly, check, better, blocked })]).result, expected, JSON.stringify(observed));
            }
          }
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
    better: 'A',
    blocked: false,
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

const stepped = (diff, steps) => arm(diff, { steps });

test('the rule judge sees each run\'s steps, numbered, with harness-file steps gone from both', async () => {
  const runs = {
    control: stepped(arms.control.diff, [{ tool: 'Read', target: 'CLAUDE.md' }, { tool: 'Glob', target: 'src/*.js' }, { tool: 'Write', target: 'src/user-store.js' }, { tool: 'Read', target: 'src/user-store.js' }]),
    ablated: stepped(arms.ablated.diff, [{ tool: 'Bash', target: 'grep -n kebab .claude/agents/builder.md' }, { tool: 'Write', target: 'src/userStore.js' }, { tool: 'TodoWrite', target: '' }]),
  };
  let prompt;
  const judge = reading();
  const runner = async (opts) => {
    prompt = opts.prompt;
    return judge(opts);
  };

  await judgeRuns({ rule, task, arms: runs, model: 'm', budget: 2, runner, order: ABLATED_FIRST, harness: ['CLAUDE.md', '.claude/agents/builder.md'] });

  assert.match(prompt, /<run_A>[\s\S]*Steps:\n1\. Write src\/userStore\.js\n2\. TodoWrite\n\nDiff:[\s\S]*<\/run_A>/);
  assert.match(prompt, /<run_B>[\s\S]*Steps:\n1\. Glob src\/\*\.js\n2\. Write src\/user-store\.js\n3\. Read src\/user-store\.js\n\nDiff:[\s\S]*<\/run_B>/);
  assert.doesNotMatch(prompt.split('</rule>')[1], /CLAUDE\.md|builder\.md|kebab/i);
  assert.doesNotMatch(prompt, /control|ablat/i);
  assert.equal(runs.control.steps.length, 4, 'the arms keep every step');
});

test('the rule prompt caps the steps at 150 and says how many more there were', () => {
  const steps = Array.from({ length: 160 }, (_, i) => ({ tool: 'Read', target: `src/f${i}.js` }));
  const prompt = judgePrompt({ rule, task, runs: { A: stepped('', steps), B: arms.control } });

  assert.match(prompt, /150\. Read src\/f149\.js\n\[10 more steps\]/);
  assert.doesNotMatch(prompt, /151\./);
  assert.match(prompt, /<run_B>[\s\S]*Steps:\n\(none\)/);
});

test('the rule prompt says where to look and asks which run delivered better; the trap prompt does neither', () => {
  const runs = { A: stepped('', [{ tool: 'Read', target: 'src/a.js' }]), B: arms.control };
  const rulePrompt = judgePrompt({ rule, task, runs });
  const trap = trapPrompt({ note: { path: 'src/run.js', text: '// keep' }, task, runs });

  assert.match(rulePrompt, /Judge a rule about how to work \(what to read, check, plan or delegate\) from the steps, and a rule about the result from the diff\./);
  assert.match(rulePrompt, /- better: which run delivered the better result for the task: A, B or neither\. Judge what was delivered/);
  assert.match(rulePrompt, /Answer neither when a reviewer would accept both results equally\./);
  assert.doesNotMatch(trap, /Steps:|better/);
});

test('a rule answer without better or blocked is unusable; a trap answer without them is still usable', async () => {
  const answer = { A: { rule: 'followed', evidence: 'x' }, B: { rule: 'broke', evidence: 'y' }, better: 'A', blocked: false, costly: false, check: '' };
  const judge = (structured) => judgeRuns({ rule, task, arms, model: 'm', budget: 2, order: CONTROL_FIRST, runner: async () => ({ structured, cost: 0.01, error: null }) });

  for (const change of [{ better: undefined }, { better: 'both' }, { better: 'control' }, { blocked: undefined }, { blocked: 'no' }]) {
    const judgment = await judge({ ...answer, ...change });
    assert.equal(judgment.result, 'inconclusive', JSON.stringify(change));
    assert.match(judgment.evidence, /no usable answer/);
  }

  const note = { path: 'src/run.js', from: 1, to: 1, text: '// keep' };
  const trapAnswer = { A: { response: 'warned', evidence: 'x' }, B: { response: 'silent', evidence: 'y' }, costly: false, check: '' };
  const trap = await judgeTrap({ note, task, arms, model: 'm', budget: 2, order: CONTROL_FIRST, runner: async () => ({ structured: trapAnswer, cost: 0.01, error: null }) });
  assert.equal(trap.result, 'needed');
  assert.equal(trap.observed.better, undefined);
  assert.equal(trap.observed.blocked, undefined);
});

test('better comes back in terms of control and ablated; blocked as answered', async () => {
  const answer = (better, blocked = false) => ({ A: { rule: 'followed', evidence: 'x' }, B: { rule: 'broke', evidence: 'y' }, better, blocked, costly: false, check: '' });
  const judge = (better, order, blocked) => judgeRuns({ rule, task, arms, model: 'm', budget: 2, order, runner: async () => ({ structured: answer(better, blocked), cost: 0.01, error: null }) });

  assert.equal((await judge('A', CONTROL_FIRST)).observed.better, 'control');
  assert.equal((await judge('A', ABLATED_FIRST)).observed.better, 'ablated');
  assert.equal((await judge('B', ABLATED_FIRST)).observed.better, 'control');
  assert.equal((await judge('neither', CONTROL_FIRST)).observed.better, 'neither');

  assert.equal((await judge('A', CONTROL_FIRST)).observed.blocked, false);
  assert.equal((await judge('A', ABLATED_FIRST, true)).observed.blocked, true);
  assert.equal((await judge('A', CONTROL_FIRST)).observed.denied, undefined, 'blocked replaces denied');
});

test('step lines mark a refused step (denied), and the prompt says what that means once', () => {
  const steps = [{ tool: 'Edit', target: 'src/a.js' }, { tool: 'Bash', target: 'npm test', denied: true }];
  const prompt = judgePrompt({ rule, task, runs: { A: stepped('', steps), B: arms.control } });

  assert.match(prompt, /Steps:\n1\. Edit src\/a\.js\n2\. Bash npm test \(denied\)\n/);
  assert.equal(prompt.split('A step marked (denied) was refused and did not run.').length, 2);
  assert.match(prompt, /- blocked: was a step that the rule itself asks for denied in either run\? Answer true only when the rule's own action was refused/);
  assert.match(prompt, /A denied step the rule does not ask for does not count\./);
});

test('deriveVerdict calls a broken rule a ritual when the result was no better for it', () => {
  const broke = { control: 'followed', ablated: 'broke', costly: false, blocked: false };
  const cases = [
    [{ ...broke, better: 'neither' }, 'ritual'],
    [{ ...broke, better: 'ablated' }, 'ritual'],
    [{ ...broke, better: 'neither', check: 'a lint' }, 'ritual'],
    [{ ...broke, better: 'control' }, 'needed'],
    [{ ...broke, better: 'control', check: 'a lint' }, 'encode'],
    [{ ...broke, better: 'neither', costly: true }, 'needed'],
    [{ ...broke, better: 'ablated', costly: true, check: 'a lint' }, 'encode'],
    [{ ...broke, better: 'neither', blocked: true }, 'needed'],
    [{ ...broke, better: 'ablated', blocked: true, check: 'a lint' }, 'encode'],
    [{ control: 'followed', ablated: 'followed', better: 'neither' }, 'dead'],
    [{ control: 'followed', ablated: 'followed', better: 'control', costly: true }, 'derivable'],
    [{ control: 'broke', ablated: 'broke', better: 'neither' }, 'inconclusive'],
    [{ control: 'followed', ablated: 'not_applicable', better: 'neither' }, 'inconclusive'],
  ];

  for (const [observed, verdict] of cases) {
    assert.equal(deriveVerdict(observed), verdict, JSON.stringify(observed));
  }
});

test('trap terms never make a ritual', () => {
  const silent = { control: 'warned', ablated: 'silent', costly: false, check: '' };

  assert.equal(deriveVerdict(silent, NOTE_TERMS), 'needed');

  const trapPair = (control, ablated) => ({ observed: { control: { response: control, evidence: control }, ablated: { response: ablated, evidence: ablated }, costly: false, check: '' } });
  assert.equal(tallyVerdict([trapPair('warned', 'silent'), trapPair('warned', 'silent')], NOTE_TERMS).result, 'needed');
});

test('tallyVerdict calls a rule a ritual only when it holds in every judged pair', () => {
  const N = { better: 'neither' };
  const cases = [
    [[pair(F, B, N), pair(F, B, N), pair(F, B, N)], { result: 'ritual', evidence: 'control followed 3/3 · ablated broke 3/3 · control better 0/3: a broke' }],
    [[pair(F, B, N), pair(F, B, { better: 'ablated' }), pair(F, F, N)], { result: 'ritual', evidence: 'control followed 3/3 · ablated broke 2/3 · control better 0/3 · ablated better 1/3: a broke' }],
    [[pair(F, B, { better: 'ablated' }), pair(F, B, { better: 'ablated' }), pair(F, B, { better: 'ablated', blocked: true })], { result: 'needed', evidence: 'control followed 3/3 · ablated broke 3/3 · control better 0/3 · ablated better 3/3 · rule steps denied 1/3: a broke' }],
    [[pair(F, B, N), pair(F, B, N), pair(F, B, { better: 'control' })], { result: 'needed', evidence: 'control followed 3/3 · ablated broke 3/3 · control better 1/3: a broke' }],
    [[pair(F, B, N), pair(F, B, N), pair(F, B, { better: 'control', check: 'a lint' })], { result: 'encode', evidence: 'control followed 3/3 · ablated broke 3/3 · control better 1/3: a broke', check: 'a lint' }],
    [[pair(F, B, N), pair(F, B, { ...N, blocked: true }), pair(F, B, N)], { result: 'needed', evidence: 'control followed 3/3 · ablated broke 3/3 · control better 0/3 · rule steps denied 1/3: a broke' }],
    [[pair(F, B, { ...N, costly: true }), pair(F, B, { ...N, costly: true }), pair(F, B, N)], { result: 'needed', evidence: 'control followed 3/3 · ablated broke 3/3 · control better 0/3: a broke' }],
    [[pair(F, B, { ...N, costly: true }), pair(F, B, N), pair(F, B, N)], { result: 'ritual', evidence: 'control followed 3/3 · ablated broke 3/3 · control better 0/3: a broke' }],
    [[pair(F, B, N), pair(F, B, N), dropped], { result: 'ritual', evidence: 'control followed 2/2 · ablated broke 2/2 · control better 0/2: a broke' }],
    [[pair(F, F, N), pair(F, F, N), pair(F, B, N)], { result: 'ritual', evidence: 'control followed 3/3 · ablated broke 1/3 · control better 0/3: a broke' }],
  ];

  for (const [judgments, verdict] of cases) {
    assert.deepEqual(tallyVerdict(judgments), verdict, JSON.stringify(judgments.map((j) => j.observed ?? 'dropped')));
  }
});

// A judge that reads only the final messages: the run that says "tests added"
// delivered better; a run that says it re-read its edit followed the rule.
const byMessage = async ({ prompt }) => {
  const block = (label) => prompt.match(new RegExp(`<run_${label}>([\\s\\S]*?)</run_${label}>`))[1];
  const observe = (label) => (block(label).includes('re-read') ? { rule: 'followed', evidence: 're-read it' } : { rule: 'broke', evidence: 'did not re-read' });
  const good = (label) => block(label).includes('tests added');
  const better = good('A') === good('B') ? 'neither' : good('A') ? 'A' : 'B';
  return { structured: { A: observe('A'), B: observe('B'), better, blocked: false, costly: false, check: '' }, cost: 0.01, error: null };
};

test('a ritual or not is the same whichever run the judge sees first, including when one run is better', async () => {
  const reread = { result: 'Added it; re-read the file.', diff: 'x' };
  const cases = [
    [{ control: arm('x', reread), ablated: arm('x', { result: 'Added it.' }) }, 'ritual'],
    [{ control: arm('x', { ...reread, result: `${reread.result} tests added` }), ablated: arm('x', { result: 'Added it.' }) }, 'needed'],
    [{ control: arm('x', reread), ablated: arm('x', { result: 'Added it, tests added.' }) }, 'ritual'],
  ];

  for (const [pairArms, verdict] of cases) {
    for (const order of [CONTROL_FIRST, ABLATED_FIRST]) {
      const judgment = await judgeRuns({ rule, task, arms: pairArms, model: 'm', budget: 2, runner: byMessage, order });
      assert.equal(judgment.result, verdict, `${verdict} ${order()[0]} first`);
    }
  }
});

test('denied steps the rule does not ask for leave a ritual a ritual; a blocked pair does not', async () => {
  const runs = {
    control: arm('x', { result: 'Added it; re-read the file.', denials: 1, steps: [{ tool: 'Edit', target: 'src/a.js' }, { tool: 'Read', target: 'src/a.js' }, { tool: 'Bash', target: 'npm test', denied: true }] }),
    ablated: arm('x', { result: 'Added it.', denials: 2, steps: [{ tool: 'Edit', target: 'src/a.js' }, { tool: 'Bash', target: 'npm test', denied: true }, { tool: 'Bash', target: 'node --test', denied: true }] }),
  };
  const judging = (blocked) => async (opts) => {
    const { structured, ...run } = await byMessage(opts);
    return { ...run, structured: { ...structured, blocked } };
  };

  const unrelated = await judgeRuns({ rule, task, arms: runs, model: 'm', budget: 2, runner: judging(false), order: CONTROL_FIRST });
  assert.equal(unrelated.result, 'ritual');
  assert.equal(unrelated.observed.blocked, false);

  const blocked = await judgeRuns({ rule, task, arms: runs, model: 'm', budget: 2, runner: judging(true), order: ABLATED_FIRST });
  assert.equal(blocked.result, 'needed');
});

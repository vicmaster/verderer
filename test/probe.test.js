import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execSync } from 'node:child_process';
import { parseRules, ruleId } from '../src/parse.js';
import { ablate, probe, staleQueue, rulePrice } from '../src/probe.js';
import { judgeRuns } from '../src/judge.js';
import { saveLedger, loadLedger } from '../src/ledger.js';

const HARNESS = `# repo

## Conventions
- Name files in kebab-case.
- Tests live next to the code.
  They end in \`.test.js\`:
  \`\`\`
  foo.test.js
  \`\`\`
- Never edit dist/.

**Prefer small modules.** One job each.
`;

const TESTS_RULE = ruleId(parseRules(HARNESS, 'CLAUDE.md')[1].text);
const KEBAB_RULE = ruleId('Name files in kebab-case.');

test('parse records where a rule ends, fenced examples included', () => {
  const rules = parseRules(HARNESS, 'CLAUDE.md');

  assert.deepEqual(rules.map((r) => [r.line, r.end]), [[4, 4], [5, 9], [10, 10], [12, 12]]);
});

test('ablate removes every line of one rule and nothing else', () => {
  const ablated = ablate(HARNESS, 'CLAUDE.md', TESTS_RULE);

  assert.equal(ablated, HARNESS.replace(/- Tests live[\s\S]*?```\n  foo\.test\.js\n  ```\n/, ''));
  assert.deepEqual(parseRules(ablated, 'CLAUDE.md').map((r) => r.text), [
    'Name files in kebab-case.',
    'Never edit dist/.',
    '**Prefer small modules.** One job each.',
  ]);
});

test('ablate removes a bold-led paragraph rule', () => {
  const id = ruleId('**Prefer small modules.** One job each.');

  assert.doesNotMatch(ablate(HARNESS, 'CLAUDE.md', id), /small modules/);
});

test('ablate returns null when the rule is not in the file', () => {
  assert.equal(ablate(HARNESS, 'CLAUDE.md', 'ffffffffffff'), null);
});

// A repo with a tracked CLAUDE.md, a scanned ledger, and a fake agent that
// names its new file in kebab-case only when the harness tells it to.
function repoWithLedger(t) {
  const dir = mkdtempSync(join(tmpdir(), 'verderer-probe-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  execSync('git init -q && git config user.email t@t && git config user.name t', { cwd: dir });
  writeFileSync(join(dir, 'CLAUDE.md'), HARNESS);
  writeFileSync(join(dir, 'index.js'), 'export {};\n');
  execSync('git add -A && git commit -qm init', { cwd: dir });

  const rules = parseRules(HARNESS, 'CLAUDE.md').map((r) => ({ ...r, status: 'active', lastVerdict: null }));
  saveLedger(dir, { version: 1, model: { id: 'claude-test-1' }, rules });
  return dir;
}

const kebabAgent = (calls) => async ({ cwd, task, model, budget }) => {
  calls.push({ cwd, task, model, budget });
  const kebab = readFileSync(join(cwd, 'CLAUDE.md'), 'utf8').includes('kebab-case');
  writeFileSync(join(cwd, kebab ? 'user-store.js' : 'userStore.js'), 'export {};\n');
  return { result: 'added the store', cost: 0.5, turns: 3, denials: 0, error: null };
};

// A judge that reads its prompt the way a real one would: each run block on
// its own diff, blind to which arm it came from. calls counts judge model calls.
const readingJudge = ({ check = '', calls = [] } = {}) => (opts) => {
  const runner = async ({ prompt }) => {
    calls.push(prompt);
    const broke = (label) => prompt.match(new RegExp(`<run_${label}>([\\s\\S]*?)</run_${label}>`))[1].includes('userStore.js');
    const observe = (label) => (broke(label)
      ? { rule: 'broke', evidence: 'named the file userStore.js' }
      : { rule: 'followed', evidence: 'named the file user-store.js' });
    const better = broke('A') === broke('B') ? 'neither' : broke('A') ? 'B' : 'A';
    return { structured: { A: observe('A'), B: observe('B'), better, blocked: false, costly: false, check }, cost: 0.25, error: null };
  };
  return judgeRuns({ ...opts, runner });
};

const fakeJudge = readingJudge();

test('probe runs three pairs by default and tallies one verdict', async (t) => {
  const dir = repoWithLedger(t);
  const calls = [];
  const judged = [];
  const now = new Date('2026-11-09T10:00:00Z');

  const { report, path, worktrees } = await probe(dir, KEBAB_RULE.slice(0, 6), {
    task: 'add a user store module',
    runner: kebabAgent(calls),
    judge: readingJudge({ calls: judged }),
    now,
  });

  assert.equal(calls.length, 6);
  assert.equal(judged.length, 3);
  assert.ok(calls.every((c) => c.model === 'claude-test-1' && c.budget === 2 && c.task === 'add a user store module'));
  assert.equal(new Set(calls.map((c) => c.cwd)).size, 6, 'every run has its own worktree');

  assert.equal(report.runs, 3);
  assert.equal(report.pairs.length, 3);
  for (const { arms, judge } of report.pairs) {
    assert.match(arms.control.diff, /user-store\.js/);
    assert.match(arms.ablated.diff, /userStore\.js/);
    assert.doesNotMatch(arms.ablated.diff, /CLAUDE\.md/, 'the planted harness is not part of the diff');
    assert.equal(arms.control.cost, 0.5);
    assert.equal(judge.result, 'needed');
    assert.ok(judge.labels && judge.answer, 'each pair keeps its own judge entry');
  }

  assert.equal(report.rule.id, KEBAB_RULE);
  assert.deepEqual(report.judge, { result: 'needed', evidence: 'control followed 3/3 · ablated broke 3/3 · control better 3/3: named the file userStore.js', cost: 0.75 });

  assert.equal(path, join(dir, '.claude', 'verderer-probes', KEBAB_RULE, '2026-11-09T10-00-00.json'));
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), report);

  assert.equal(worktrees, null);
  assert.ok(calls.every((c) => !existsSync(c.cwd)), 'worktrees are cleaned up');
  assert.equal(execSync('git worktree list', { cwd: dir, encoding: 'utf8' }).trim().split('\n').length, 1);
  assert.equal(readFileSync(join(dir, 'CLAUDE.md'), 'utf8'), HARNESS, 'the real harness is untouched');
});

test('--runs 1 is one pair: two runs, one judge call, the same verdict', async (t) => {
  const dir = repoWithLedger(t);
  const calls = [];
  const judged = [];

  const { report } = await probe(dir, KEBAB_RULE, { task: 'x', runs: 1, runner: kebabAgent(calls), judge: readingJudge({ calls: judged }) });

  assert.equal(calls.length, 2);
  assert.equal(judged.length, 1);
  assert.equal(report.pairs.length, 1);
  assert.equal(report.judge.result, 'needed');
  assert.equal(report.judge.result, report.pairs[0].judge.result);
});

test('a failed run drops only its pair, without calling the judge for it', async (t) => {
  const dir = repoWithLedger(t);
  const judged = [];
  const agent = kebabAgent([]);
  // Runs start in pair order, control first; the second ablated run fails.
  let ablatedRuns = 0;
  const isAblated = (cwd) => !readFileSync(join(cwd, 'CLAUDE.md'), 'utf8').includes('kebab-case');
  const flaky = async (opts) => (isAblated(opts.cwd) && ++ablatedRuns === 2 ? { result: '', cost: 2, turns: 9, denials: 0, error: 'error_max_budget_usd' } : agent(opts));

  const { report } = await probe(dir, KEBAB_RULE, { task: 'x', runner: flaky, judge: readingJudge({ calls: judged }) });

  assert.equal(judged.length, 2);
  assert.deepEqual(report.pairs[1].judge, { result: 'inconclusive', evidence: 'the ablated run failed: error_max_budget_usd', cost: null });
  assert.equal(report.judge.result, 'needed');
  assert.match(report.judge.evidence, /^control followed 2\/2 · ablated broke 2\/2 · control better 2\/2: /);
  assert.equal(report.judge.cost, 0.5);
});

test('probe refuses a --runs that is not a whole number of 1 or more', async (t) => {
  const dir = repoWithLedger(t);

  for (const runs of [0, -1, 1.5, NaN]) {
    await assert.rejects(probe(dir, KEBAB_RULE, { task: 'x', runs, runner: kebabAgent([]), judge: fakeJudge }), /--runs must be a whole number/);
  }
});

test('a conclusive probe keeps its task on the rule; an inconclusive one does not', async (t) => {
  const dir = repoWithLedger(t);
  const task = 'add a user store module';
  const ruleIn = (id) => loadLedger(dir).rules.find((r) => r.id === id);

  await probe(dir, KEBAB_RULE, { task, runs: 1, runner: kebabAgent([]), judge: fakeJudge });
  assert.deepEqual(ruleIn(KEBAB_RULE).probe, { task });

  const failing = async () => ({ result: 'inconclusive', evidence: 'the judge failed: no usable answer', cost: 0.1 });
  const { report } = await probe(dir, TESTS_RULE, { task, runs: 1, runner: kebabAgent([]), judge: failing });
  assert.equal(report.judge.result, 'inconclusive');
  assert.equal(ruleIn(TESTS_RULE).probe, undefined);
});

test('an encode verdict keeps its check in the report and its task on the rule', async (t) => {
  const dir = repoWithLedger(t);

  const { report, path } = await probe(dir, KEBAB_RULE, { task: 'add a user store module', runs: 2, runner: kebabAgent([]), judge: readingJudge({ check: 'eslint unicorn/filename-case' }) });

  assert.equal(report.judge.result, 'encode');
  assert.equal(report.judge.check, 'eslint unicorn/filename-case');
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).judge.check, 'eslint unicorn/filename-case');
  assert.equal(loadLedger(dir).rules.find((r) => r.id === KEBAB_RULE).probe.task, 'add a user store module');
});

test('each pair in the report records which run the blind judge saw as A and B', async (t) => {
  const dir = repoWithLedger(t);
  const answer = { A: { rule: 'broke', evidence: 'wrote userStore.js' }, B: { rule: 'followed', evidence: 'wrote user-store.js' }, better: 'B', blocked: false, costly: false, check: '' };
  const judge = (opts) => judgeRuns({ ...opts, order: () => ['ablated', 'control'], runner: async () => ({ structured: answer, cost: 0.1, error: null }) });

  const { report, path } = await probe(dir, KEBAB_RULE, { task: 'add a user store module', runs: 1, runner: kebabAgent([]), judge });
  const saved = JSON.parse(readFileSync(path, 'utf8'));

  assert.equal(report.judge.result, 'needed');
  assert.equal(saved.judge.evidence, 'control followed 1/1 · ablated broke 1/1 · control better 1/1: wrote userStore.js');
  assert.deepEqual(saved.pairs[0].judge.labels, { A: 'ablated', B: 'control' });
  assert.deepEqual(saved.pairs[0].judge.answer, answer);
  assert.equal(saved.pairs[0].judge.evidence, 'control: wrote user-store.js · ablated: wrote userStore.js');
});

test('the judge gets every planted harness file; the report keeps the unredacted messages', async (t) => {
  const dir = repoWithLedger(t);
  mkdirSync(join(dir, '.claude', 'agents'), { recursive: true });
  writeFileSync(join(dir, '.claude', 'agents', 'builder.md'), '- Keep functions short.\n');
  const citing = async (opts) => ({ ...(await kebabAgent([])(opts)), result: 'Added the store.\nAs CLAUDE.md says, kebab-case.' });
  let seen;
  const judge = async (opts) => {
    seen = opts.harness;
    return fakeJudge(opts);
  };

  const { path } = await probe(dir, KEBAB_RULE, { task: 'add a user store module', runs: 1, runner: citing, judge });

  assert.deepEqual(seen.sort(), ['.claude/agents/builder.md', 'CLAUDE.md']);
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).pairs[0].arms.control.result, 'Added the store.\nAs CLAUDE.md says, kebab-case.');
});

test('staleQueue splits stale verdicts by whether a saved task can re-run them', () => {
  const verdict = { result: 'needed', model: 'claude-old', evidence: 'x' };
  const ledger = {
    model: { id: 'claude-new' },
    rules: [
      { id: 'a', status: 'active', lastVerdict: verdict, probe: { task: 'do a' } },
      { id: 'b', status: 'active', lastVerdict: verdict },
      { id: 'c', status: 'active', lastVerdict: { ...verdict, model: 'claude-new' }, probe: { task: 'do c' } },
      { id: 'd', status: 'retired', lastVerdict: verdict, probe: { task: 'do d' } },
      { id: 'e', status: 'active', lastVerdict: { ...verdict, result: 'encode', check: 'a lint' }, probe: { task: 'do e' } },
    ],
  };

  const { runnable, missing } = staleQueue(ledger);

  assert.deepEqual(runnable.map((r) => r.id), ['a', 'e']);
  assert.deepEqual(missing.map((r) => r.id), ['b']);
});

test('probe plants an ignored harness file in both worktrees', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'verderer-probe-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  execSync('git init -q && git config user.email t@t && git config user.name t', { cwd: dir });
  writeFileSync(join(dir, '.gitignore'), 'CLAUDE.md\n');
  execSync('git add -A && git commit -qm init', { cwd: dir });
  writeFileSync(join(dir, 'CLAUDE.md'), HARNESS);
  const rules = parseRules(HARNESS, 'CLAUDE.md').map((r) => ({ ...r, status: 'active', lastVerdict: null }));
  saveLedger(dir, { version: 1, model: { id: 'claude-test-1' }, rules });

  const { report } = await probe(dir, KEBAB_RULE, { task: 'add a user store module', runs: 1, judge: fakeJudge, runner: kebabAgent([]) });

  assert.match(report.pairs[0].arms.control.diff, /user-store\.js/);
  assert.match(report.pairs[0].arms.ablated.diff, /userStore\.js/);
});

test('probe works from a subdirectory of the repository', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'verderer-probe-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pkg = join(dir, 'packages', 'api');
  mkdirSync(pkg, { recursive: true });

  execSync('git init -q && git config user.email t@t && git config user.name t', { cwd: dir });
  writeFileSync(join(pkg, 'CLAUDE.md'), HARNESS);
  execSync('git add -A && git commit -qm init', { cwd: dir });
  const rules = parseRules(HARNESS, 'CLAUDE.md').map((r) => ({ ...r, status: 'active', lastVerdict: null }));
  saveLedger(pkg, { version: 1, model: { id: 'claude-test-1' }, rules });

  const { report } = await probe(pkg, KEBAB_RULE, { task: 'add a user store module', runs: 1, judge: fakeJudge, runner: kebabAgent([]) });

  assert.match(report.pairs[0].arms.control.diff, /packages\/api\/user-store\.js/);
  assert.doesNotMatch(report.pairs[0].arms.ablated.diff, /CLAUDE\.md/);
});

test('probe keeps every worktree when asked', async (t) => {
  const dir = repoWithLedger(t);

  const { worktrees } = await probe(dir, KEBAB_RULE, { task: 'x', runs: 2, keep: true, judge: fakeJudge, runner: kebabAgent([]) });

  try {
    assert.equal(worktrees.length, 2);
    for (const pair of worktrees) {
      assert.ok(existsSync(join(pair.control, 'user-store.js')));
      assert.ok(existsSync(join(pair.ablated, 'userStore.js')));
      assert.doesNotMatch(readFileSync(join(pair.ablated, 'CLAUDE.md'), 'utf8'), /kebab-case/);
    }
  } finally {
    worktrees.flatMap(Object.values).forEach((p) => execSync(`git worktree remove --force ${p}`, { cwd: dir }));
  }
});

test('probe refuses without a task, a model, or a rule still in the file', async (t) => {
  const dir = repoWithLedger(t);
  const runner = kebabAgent([]);

  await assert.rejects(probe(dir, KEBAB_RULE, { runner }), /needs --task/);

  writeFileSync(join(dir, 'CLAUDE.md'), '- Something else entirely.\n');
  await assert.rejects(probe(dir, KEBAB_RULE, { task: 'x', runner }), /not in the harness files anymore/);

  saveLedger(dir, { version: 1, rules: [{ id: KEBAB_RULE, text: 'x', status: 'active' }] });
  await assert.rejects(probe(dir, KEBAB_RULE, { task: 'x', runner }), /no model recorded/);

  saveLedger(dir, { version: 1, model: { id: 'gpt-6.1-sol', source: 'codex-sessions' }, rules: [{ id: KEBAB_RULE, text: 'x', status: 'active' }] });
  await assert.rejects(probe(dir, KEBAB_RULE, { task: 'x', runner }), /comes from Codex sessions/);
});

test('probe removes the rule from a sub-agent file too', async (t) => {
  const dir = repoWithLedger(t);
  const agent = '---\nname: builder\n---\n- Name files in kebab-case.\n- Keep functions short.\n';
  mkdirSync(join(dir, '.claude', 'agents'), { recursive: true });
  writeFileSync(join(dir, '.claude', 'agents', 'builder.md'), agent);

  const { worktrees } = await probe(dir, KEBAB_RULE, { task: 'x', runs: 1, keep: true, judge: fakeJudge, runner: kebabAgent([]) });

  try {
    const planted = (arm) => readFileSync(join(worktrees[0][arm], '.claude', 'agents', 'builder.md'), 'utf8');
    assert.equal(planted('control'), agent);
    assert.equal(planted('ablated'), '---\nname: builder\n---\n- Keep functions short.\n');
  } finally {
    worktrees.flatMap(Object.values).forEach((p) => execSync(`git worktree remove --force ${p}`, { cwd: dir }));
  }
});

test('no worktree path tells the judge which arm it is reading', async (t) => {
  const dir = repoWithLedger(t);
  const prompts = [];
  const agent = kebabAgent([]);
  const telling = async (opts) => ({ ...(await agent(opts)), result: `Added the store in ${opts.cwd}.` });

  const { report, worktrees } = await probe(dir, KEBAB_RULE, { task: 'add a user store module', runs: 2, keep: true, runner: telling, judge: readingJudge({ calls: prompts }) });

  try {
    assert.match(report.pairs[0].arms.control.result, /Added the store in \//);
    for (const prompt of prompts) assert.doesNotMatch(prompt, /control|ablat/i);
    for (const path of worktrees.flatMap(Object.values)) assert.match(path, /[\/\\][0-9a-f]{12}$/);
  } finally {
    worktrees.flatMap(Object.values).forEach((p) => execSync(`git worktree remove --force ${p}`, { cwd: dir }));
  }
});

const priced = (control, ablated) => ({ arms: { control: { cost: null, turns: null, error: null, ...control }, ablated: { cost: null, turns: null, error: null, ...ablated } } });

test('rulePrice is the mean cost and turns of each arm, over the pairs where both ran', () => {
  const pairs = [
    priced({ cost: 0.6, turns: 8 }, { cost: 0.5, turns: 5 }),
    priced({ cost: 0.8, turns: 10 }, { cost: 0.6, turns: 6 }),
    priced({ cost: 2, turns: 9, error: 'error_max_budget_usd' }, { cost: 0.4, turns: 4 }),
    priced({ cost: 0.7, turns: 7 }, { cost: null, turns: null, error: 'claude not found on PATH' }),
  ];

  const price = rulePrice(pairs);

  assert.equal(price.pairs, 2);
  assert.ok(Math.abs(price.control.cost - 0.7) < 1e-9);
  assert.ok(Math.abs(price.ablated.cost - 0.55) < 1e-9);
  assert.deepEqual([price.control.turns, price.ablated.turns], [9, 5.5]);
});

test('rulePrice is null when no pair has two finished runs with a known cost', () => {
  assert.equal(rulePrice([]), null);
  assert.equal(rulePrice([priced({ cost: 0.5, turns: 3, error: 'x' }, { cost: 0.5, turns: 3 }), priced({ cost: 0.5, turns: 3 }, { cost: null, turns: 3 })]), null);
});

test('every probe report carries the price of the rule, whatever the verdict', async (t) => {
  const dir = repoWithLedger(t);

  const { report, path } = await probe(dir, KEBAB_RULE, { task: 'add a user store module', runs: 2, runner: kebabAgent([]), judge: fakeJudge });

  assert.deepEqual(report.price, { pairs: 2, control: { cost: 0.5, turns: 3 }, ablated: { cost: 0.5, turns: 3 }, sameResult: false });
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).price, report.price);
});

test('the cost difference is a price only when every judged priced pair delivered alike', () => {
  const judged = (better) => ({ ...priced({ cost: 0.6, turns: 6 }, { cost: 0.5, turns: 5 }), judge: { observed: { better } } });
  const dropped = { ...priced({ cost: 0.6, turns: 6 }, { cost: 0.5, turns: 5 }), judge: { result: 'inconclusive' } };

  assert.equal(rulePrice([judged('neither'), judged('neither'), dropped]).sameResult, true);
  assert.equal(rulePrice([judged('neither'), judged('ablated')]).sameResult, false);
  assert.equal(rulePrice([judged('control')]).sameResult, false);
  assert.equal(rulePrice([dropped]).sameResult, false, 'no judged pair says nothing about the results');
});

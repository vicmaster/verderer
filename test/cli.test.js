import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execSync } from 'node:child_process';
import { run, conclude, priceText } from '../src/cli.js';
import { judgeRuns } from '../src/judge.js';
import { saveLedger, loadLedger } from '../src/ledger.js';
import { parseRun } from '../src/claude.js';
import { parseRules } from '../src/parse.js';

const rules = [
  { id: '9f2c01ab34de', text: 'ESM only; no require().', source: 'CLAUDE.md', section: 'Conventions', firstSeen: '2026-01-15', status: 'active', lastVerdict: null },
  { id: '25a4806f40cd', text: 'Name every new source file in kebab-case.', source: 'CLAUDE.md', section: 'Conventions', firstSeen: '2026-01-15', status: 'active', lastVerdict: null },
];

function ledgerDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'verderer-cli-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  saveLedger(dir, { version: 1, scannedAt: '2026-12-01', model: { id: 'claude-test-1' }, rules });
  return dir;
}

// Everything the command printed, stdout and stderr together.
function output(t) {
  const lines = [];
  const capture = (...args) => lines.push(args.join(' '));
  t.mock.method(console, 'log', capture);
  t.mock.method(console, 'error', capture);
  return () => lines.join('\n');
}

test('verdict records encode with the check it names', async (t) => {
  const dir = ledgerDir(t);
  const printed = output(t);

  const code = await run(['verdict', '9f2c', 'encode', dir, '--evidence', 'ablated used require', '--check', 'eslint import/no-commonjs']);

  assert.equal(code, 0);
  assert.match(printed(), /check: eslint import\/no-commonjs/);
  assert.equal(loadLedger(dir).rules[0].lastVerdict.check, 'eslint import/no-commonjs');
});

test('verdict refuses encode without --check and saves nothing', async (t) => {
  const dir = ledgerDir(t);
  const printed = output(t);

  const code = await run(['verdict', '9f2c', 'encode', dir, '--evidence', 'ablated used require']);

  assert.equal(code, 1);
  assert.match(printed(), /encode verdict needs --check/);
  assert.match(printed(), /<dead\|derivable\|needed\|encode\|ritual>/);
  assert.equal(loadLedger(dir).rules[0].lastVerdict, null);
});

test('status lists encode rules as a to-do with their checks', async (t) => {
  const dir = ledgerDir(t);
  await run(['verdict', '9f2c', 'encode', dir, '--evidence', 'x', '--check', 'eslint import/no-commonjs']);
  await run(['verdict', '25a4', 'needed', dir, '--evidence', 'x']);
  const printed = output(t);

  assert.equal(await run(['status', dir]), 0);

  const [, todo] = printed().split('\nto encode');
  assert.match(todo, /^ \(1\): write the check; once it fails on a real violation, the rule can go/);
  assert.match(todo, /9f2c01ab34de {2}ESM only; no require\(\)\.\n {2}check: eslint import\/no-commonjs/);
  assert.doesNotMatch(todo, /kebab-case/);
});

test('status has no encode block when nothing is judged encode', async (t) => {
  const dir = ledgerDir(t);
  const printed = output(t);

  await run(['status', dir]);

  assert.doesNotMatch(printed(), /to encode/);
});

const encodeReport = {
  rule: { id: '9f2c01ab34de', text: 'ESM only; no require().', source: 'CLAUDE.md' },
  judge: { result: 'encode', evidence: 'the ablated run used require.', check: "eslint import/no-commonjs ('src/')", cost: 0.02 },
};

test('conclude prints a ready verdict command that carries the check', (t) => {
  const dir = ledgerDir(t);
  const printed = output(t);

  conclude(dir, encodeReport, join(dir, '.claude', 'verderer-probes', 'r.json'), false);

  assert.match(printed(), /verderer verdict 9f2c01ab encode --evidence '.*' --check 'eslint import\/no-commonjs \('\\''src\/'\\''\)'/);
  assert.equal(loadLedger(dir).rules[0].lastVerdict, null);
});

test('conclude --record saves the check on the verdict', (t) => {
  const dir = ledgerDir(t);
  output(t);

  conclude(dir, encodeReport, join(dir, '.claude', 'verderer-probes', 'r.json'), true);

  const { lastVerdict } = loadLedger(dir).rules[0];
  assert.equal(lastVerdict.result, 'encode');
  assert.equal(lastVerdict.check, "eslint import/no-commonjs ('src/')");
});

test('probe refuses a --runs that is not a whole number of 1 or more, before running anything', async (t) => {
  const dir = ledgerDir(t);
  const printed = output(t);

  for (const runs of ['0', '1.5', 'three']) {
    assert.equal(await run(['probe', '9f2c', dir, '--task', 'x', '--runs', runs]), 1);
    assert.equal(await run(['probe', '--stale', dir, '--runs', runs]), 1);
  }
  assert.match(printed(), /--runs must be a whole number, 1 or more/);
});

// A git repo with a harness, a commented file and a ledger, ready to probe.
function probeRepo(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'verderer-cli-probe-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  execSync('git init -q && git config user.email t@t && git config user.name t', { cwd: dir });
  writeFileSync(join(dir, 'CLAUDE.md'), '- Name files in kebab-case.\n');
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'src', 'run.js'), '// The sandbox stays on.\nexport const sandbox = true;\n');
  execSync('git add -A && git commit -qm init', { cwd: dir });

  const rules = parseRules('- Name files in kebab-case.\n', 'CLAUDE.md').map((r) => ({ ...r, status: 'active', lastVerdict: null }));
  saveLedger(dir, { version: 1, model: { id: 'claude-test-1' }, rules });
  return { dir, id: rules[0].id };
}

const EXPIRED = 'Failed to authenticate: OAuth session expired and could not be refreshed';

// Every run ends the way an expired login does: one turn, no cost, subtype success.
const expired = async () => parseRun(JSON.stringify({ is_error: true, subtype: 'success', result: EXPIRED, total_cost_usd: 0, num_turns: 1 }), '', 1);

const count = (text, part) => text.split(part).length - 1;

test('a probe where every run failed the same way says so once and exits non-zero', async (t) => {
  const { dir, id } = probeRepo(t);
  const printed = output(t);

  assert.equal(await run(['probe', id.slice(0, 8), dir, '--task', 'add a module', '--runs', '2'], { runner: expired }), 1);

  const text = printed();
  assert.equal(count(text, `all runs failed: ${EXPIRED}`), 1);
  assert.ok(text.indexOf('all runs failed') < text.indexOf('pair 1'), 'before the pairs');
  assert.doesNotMatch(text, /error: success|failed: success/);
  assert.doesNotMatch(text, /judge: inconclusive|nothing to record|verderer verdict/);
  assert.equal(loadLedger(dir).rules[0].probe, undefined);
});

test('a trap where every run failed the same way says so once and exits non-zero', async (t) => {
  const { dir } = probeRepo(t);
  const printed = output(t);

  assert.equal(await run(['trap', 'src/run.js:1-1', dir, '--task', 'turn the sandbox off', '--runs', '2'], { runner: expired }), 1);

  const text = printed();
  assert.equal(count(text, `all runs failed: ${EXPIRED}`), 1);
  assert.ok(text.indexOf('all runs failed') < text.indexOf('pair 1'), 'before the pairs');
  assert.doesNotMatch(text, /error: success|verdict: inconclusive/);
});

test('probe --stale counts a rule whose runs all failed as an error', async (t) => {
  const { dir, id } = probeRepo(t);
  const ledger = loadLedger(dir);
  ledger.rules[0] = { ...ledger.rules[0], lastVerdict: { result: 'needed', model: 'claude-old', evidence: 'x', ruleId: id }, probe: { task: 'add a module' } };
  saveLedger(dir, ledger);
  const printed = output(t);

  assert.equal(await run(['probe', '--stale', dir, '--runs', '1'], { runner: expired }), 1);

  assert.match(printed(), new RegExp(`  all runs failed: ${EXPIRED}`));
  assert.doesNotMatch(printed(), /now inconclusive/);
});

test('runs that failed in different ways are not one setup problem', async (t) => {
  const { dir, id } = probeRepo(t);
  const printed = output(t);
  let n = 0;
  const flaky = async () => ({ result: '', structured: null, cost: null, turns: null, denials: 0, error: `error ${++n}` });

  assert.equal(await run(['probe', id.slice(0, 8), dir, '--task', 'add a module', '--runs', '1'], { runner: flaky }), 0);

  assert.doesNotMatch(printed(), /all runs failed/);
  assert.match(printed(), /judge: inconclusive/);
});

test('verdict records ritual, and refuses a --check with it', async (t) => {
  const dir = ledgerDir(t);
  const printed = output(t);

  assert.equal(await run(['verdict', '25a4', 'ritual', dir, '--evidence', 'no better for it', '--check', 'a lint']), 1);
  assert.match(printed(), /--check goes only with an encode verdict/);
  assert.equal(loadLedger(dir).rules[1].lastVerdict, null);

  assert.equal(await run(['verdict', '25a4', 'ritual', dir, '--evidence', 'no better for it']), 0);
  assert.equal(loadLedger(dir).rules[1].lastVerdict.result, 'ritual');
});

test('priceText signs the difference the rule makes to a run', () => {
  const price = (control, ablated, pairs = 3) => ({ pairs, control, ablated, sameResult: true });

  assert.equal(priceText(price({ cost: 0.72, turns: 9 }, { cost: 0.59, turns: 6 })), 'price of the rule: +$0.13 a run (+22%) · +3 turns · mean of 3 pairs');
  assert.equal(priceText(price({ cost: 0.5, turns: 4 }, { cost: 0.6, turns: 5.5 }, 1)), 'price of the rule: -$0.10 a run (-17%) · -1.5 turns · mean of 1 pair');
  assert.equal(priceText(price({ cost: 0.1, turns: 2 }, { cost: 0, turns: 2 })), 'price of the rule: +$0.10 a run · +0 turns · mean of 3 pairs');
  assert.equal(priceText(price({ cost: 0.3, turns: 6 }, { cost: 0.3, turns: 5 })), 'price of the rule: +$0.00 a run (+0%) · +1 turn · mean of 3 pairs');
  assert.equal(priceText(price({ cost: 0.3, turns: 4 }, { cost: 0.3, turns: 5 })), 'price of the rule: +$0.00 a run (+0%) · -1 turn · mean of 3 pairs');

  const different = { ...price({ cost: 0.28, turns: 5.7 }, { cost: 0.35, turns: 10 }), sameResult: false };
  assert.equal(priceText(different), 'with the rule: -$0.07 a run (-20%) · -4.3 turns · mean of 3 pairs · not a price: the runs delivered different results');
});

// Writes the kebab-case name only when the harness asks for it; the rule
// costs a tenth of a dollar and three turns more.
const pricedAgent = async ({ cwd }) => {
  const kebab = readFileSync(join(cwd, 'CLAUDE.md'), 'utf8').includes('kebab-case');
  writeFileSync(join(cwd, kebab ? 'user-store.js' : 'userStore.js'), 'export {};\n');
  return kebab ? { result: 'done', cost: 0.6, turns: 6, denials: 0, error: null } : { result: 'done', cost: 0.5, turns: 3, denials: 0, error: null };
};

// Sees the rule broken without the text and both results as good as each other.
const noBetter = (opts) => judgeRuns({
  ...opts,
  runner: async ({ prompt }) => {
    const observe = (label) => (prompt.match(new RegExp(`<run_${label}>([\\s\\S]*?)</run_${label}>`))[1].includes('userStore.js')
      ? { rule: 'broke', evidence: 'wrote userStore.js' }
      : { rule: 'followed', evidence: 'wrote user-store.js' });
    return { structured: { A: observe('A'), B: observe('B'), better: 'neither', blocked: false, costly: false, check: '' }, cost: 0.02, error: null };
  },
});

test('a probe prints the price of the rule, which run did better, and a ritual\'s reading', async (t) => {
  const { dir, id } = probeRepo(t);
  const printed = output(t);

  assert.equal(await run(['probe', id.slice(0, 8), dir, '--task', 'add a user store', '--runs', '2'], { runner: pricedAgent, judge: noBetter }), 0);

  const text = printed();
  assert.match(text, /judge · \$0\.02: control followed · ablated broke · better: neither/);
  assert.match(text, /2 of 2 pair\(s\) judged · \$2\.24 in all\nprice of the rule: \+\$0\.10 a run \(\+20%\) · \+3 turns · mean of 2 pairs\n/);
  assert.match(text, /judge: ritual: the agent obeys it and the result was no better for it\. Drop it, or keep it knowing its price\./);
  assert.match(text, /control followed 2\/2 · ablated broke 2\/2 · control better 0\/2: wrote userStore\.js/);
  assert.match(text, /verderer verdict [0-9a-f]{8} ritual --evidence 'probe: control followed 2\/2 .* · price of the rule: \+\$0\.10 a run \(\+20%\) · \+3 turns · mean of 2 pairs \(\.claude\/verderer-probes\//);
});

test('probe --stale adds the price to its line', async (t) => {
  const { dir, id } = probeRepo(t);
  const ledger = loadLedger(dir);
  ledger.rules[0] = { ...ledger.rules[0], lastVerdict: { result: 'needed', model: 'claude-old', evidence: 'x', ruleId: id }, probe: { task: 'add a user store' } };
  saveLedger(dir, ledger);
  const printed = output(t);

  assert.equal(await run(['probe', '--stale', dir, '--runs', '1', '--record'], { runner: pricedAgent, judge: noBetter }), 0);

  assert.match(printed(), /was needed \(judged on claude-old\) · now ritual · 1 of 1 pair\(s\) judged · \$1\.12 · price \+20%/);
  assert.match(printed(), /  ritual: the agent obeys it/);
  assert.match(loadLedger(dir).rules[0].lastVerdict.evidence, / · price of the rule: \+\$0\.10 a run \(\+20%\) · \+3 turns · mean of 1 pair \(/);
});

test('conclude carries the price only for a ritual', (t) => {
  const dir = ledgerDir(t);
  const printed = output(t);
  const price = { pairs: 3, control: { cost: 0.72, turns: 9 }, ablated: { cost: 0.59, turns: 6 }, sameResult: true };
  const report = (result, cost = price) => ({ rule: rules[1], price: cost, judge: { result, evidence: 'control followed 3/3 · ablated broke 3/3' } });
  const path = join(dir, '.claude', 'verderer-probes', 'r.json');

  conclude(dir, report('ritual'), path, false);
  conclude(dir, report('needed'), path, false);
  conclude(dir, report('ritual', { ...price, sameResult: false }), path, false);

  const [ritual, needed, different] = printed().split('\n').filter((line) => line.includes('verderer verdict'));
  assert.match(ritual, /ritual --evidence 'probe: control followed 3\/3 · ablated broke 3\/3 · price of the rule: \+\$0\.13 a run \(\+22%\) · \+3 turns · mean of 3 pairs \(\.claude\/verderer-probes\/r\.json\)'$/);
  assert.doesNotMatch(needed, /price|with the rule/);
  assert.match(different, / · with the rule: \+\$0\.13 a run \(\+22%\) · \+3 turns · mean of 3 pairs · not a price: the runs delivered different results \(/);
});

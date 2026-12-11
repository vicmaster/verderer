import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseStream } from '../src/claude.js';

// A real stream-json run (Claude Code 2.1.337, Haiku), trimmed, its cwd renamed /work/repo.
const STREAM = readFileSync(new URL('./fixtures/stream.jsonl', import.meta.url), 'utf8');

const call = (name, input, parent = null) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'x', name, input }] }, parent_tool_use_id: parent });
const result = (extra = {}) => JSON.stringify({ type: 'result', subtype: 'success', is_error: false, num_turns: 2, total_cost_usd: 0.1, permission_denials: [], result: 'done', ...extra });

test('parseStream reads the steps in order and the run from the result line', () => {
  const run = parseStream(STREAM, '', 0, '/work/repo');

  assert.deepEqual(run.steps, [
    { tool: 'Bash', target: 'grep -rn "add" --include="*" . | grep -v "^./.git/" | head -50; echo "---"; ls -la; echo "---"; ls -la src 2>/dev/null' },
    { tool: 'Read', target: 'src/math.js' },
    { tool: 'Edit', target: 'src/math.js' },
    { tool: 'Bash', target: 'ls src && echo "---" && cat src/math.js' },
  ]);
  assert.equal(run.cost, 0.00738616);
  assert.equal(run.turns, 5);
  assert.equal(run.denials, 0);
  assert.equal(run.error, null);
  assert.match(run.result, /^`add` is defined in `src\/math\.js`/);
});

test('parseStream counts denials and reads errors from the result line', () => {
  const denied = STREAM.replace('"permission_denials":[]', '"permission_denials":[{"tool_name":"Bash"},{"tool_name":"Bash"}]');
  assert.equal(parseStream(denied, '', 0, '/work/repo').denials, 2);

  const capped = [call('Read', { file_path: 'a.js' }), result({ is_error: true, subtype: 'error_max_budget_usd', result: '' })].join('\n');
  assert.equal(parseStream(capped, '', 1, '/w').error, 'error_max_budget_usd');
});

test('a stream with no result line is a failed run', () => {
  const cut = STREAM.split('\n').filter((line) => !line.includes('"type":"result"')).join('\n');

  const run = parseStream(cut, '', 1, '/work/repo');
  assert.equal(run.error, 'no result in the stream: claude exited with 1');
  assert.equal(run.cost, null);
  assert.equal(run.turns, null);

  assert.equal(parseStream('', 'Invalid model', 1, '/w').error, 'Invalid model');
  assert.deepEqual(parseStream('', '', 1, '/w').steps, []);
});

test('a step names what the call touched, on one line, relative to the run, capped at 160', () => {
  const stream = [
    JSON.stringify({ type: 'system', subtype: 'init', cwd: '/private/w' }),
    call('Grep', { pattern: 'userStore', path: '/w/src' }),
    call('Glob', { pattern: '**/*.js' }),
    call('Write', { file_path: '/private/w/src/user-store.js', content: 'x' }),
    call('Bash', { command: 'npm test\n  -- --watch=false', description: 'Run the tests' }),
    call('Task', { description: 'Review the change', prompt: 'Look at /w/src', subagent_type: 'general-purpose' }),
    call('Read', { file_path: '/w/src/a.js' }, 'toolu_parent'),
    call('Bash', { command: `echo ${'x'.repeat(300)}` }),
    call('LS', { path: '/w' }),
    call('TodoWrite', { todos: [] }),
    result(),
  ].join('\n');

  const { steps } = parseStream(stream, '', 0, '/w');

  assert.deepEqual(steps.slice(0, 6), [
    { tool: 'Grep', target: 'userStore' },
    { tool: 'Glob', target: '**/*.js' },
    { tool: 'Write', target: 'src/user-store.js' },
    { tool: 'Bash', target: 'npm test -- --watch=false' },
    { tool: 'Task', target: 'Review the change' },
    { tool: 'Bash', target: steps[5].target },
  ]);
  assert.equal(steps[5].target.length, 160);
  assert.ok(steps[5].target.endsWith('…'));
  assert.deepEqual(steps.slice(6), [{ tool: 'LS', target: '.' }, { tool: 'TodoWrite', target: '' }]);
  assert.ok(!steps.some((s) => s.target === 'src/a.js'), 'a sub-agent\'s own calls stay inside its step');
});

// A real run (Claude Code 2.1.337, Haiku, acceptEdits) whose npm test call was refused.
const DENIED = readFileSync(new URL('./fixtures/stream-denied.jsonl', import.meta.url), 'utf8');

test('a refused call is a denied step, matched by its tool_use_id', () => {
  const run = parseStream(DENIED, '', 0, '/work/repo');

  assert.equal(run.denials, 1);
  assert.deepEqual(run.steps.map(({ tool, denied }) => [tool, denied ?? false]), [['Read', false], ['Edit', false], ['Bash', true], ['Bash', false]]);
  assert.match(run.steps[2].target, /^npm test;/);
  assert.equal(run.steps[3].target, 'touch done.txt && ls -l done.txt');
});

test('a denial without a tool_use_id matches a call by tool and input, once each', () => {
  const stream = [
    call('Bash', { command: 'npm test' }),
    call('Bash', { command: 'npm test' }),
    call('Bash', { command: 'ls' }),
    result({ permission_denials: [{ tool_name: 'Bash', tool_input: { command: 'npm test' } }] }),
  ].join('\n');

  assert.deepEqual(parseStream(stream, '', 0, '/w').steps.map((s) => s.denied ?? false), [true, false, false]);
});

test('a bare run directory becomes . wherever it appears in a step', () => {
  const cwd = '/tmp/verderer-probe-abc/1/3fa9c1d2e4b5';
  const stream = [
    call('Bash', { command: `cd ${cwd} && npm test` }),
    call('Bash', { command: `git -C ${cwd} status` }),
    call('Bash', { command: `ls "${cwd}"` }),
    call('Bash', { command: `cat ${cwd}/src/a.js ${cwd}2/b.js` }),
    result(),
  ].join('\n');

  assert.deepEqual(parseStream(stream, '', 0, cwd).steps.map((s) => s.target), [
    'cd . && npm test',
    'git -C . status',
    'ls "."',
    `cat src/a.js ${cwd}2/b.js`,
  ]);
});

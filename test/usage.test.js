import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { lineEvents, opens, usage } from '../src/usage.js';
import { claudeProjectDir } from '../src/model.js';
import { run } from '../src/cli.js';
import { saveLedger } from '../src/ledger.js';

// Handwritten log lines in the shape Claude Code writes, with made-up content.
const toolUse = (at, name, input, extra = {}) =>
  JSON.stringify({ type: 'assistant', timestamp: at, ...extra, message: { content: [{ type: 'tool_use', name, input }] } });
const command = (at, name) =>
  JSON.stringify({ type: 'user', timestamp: at, message: { content: `<command-name>/${name}</command-name>\n<command-message>${name}</command-message>` } });
const chat = (at) => JSON.stringify({ type: 'user', timestamp: at, message: { content: 'made-up question' } });

function tempDir(t, prefix) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function write(root, files) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

function repo(t) {
  const dir = tempDir(t, 'verderer-usage-repo-');
  write(dir, {
    'CLAUDE.md': '- Always loaded.\n',
    '.claude/skills/deploy/SKILL.md': '---\nname: deploy\n---\n- Tag before deploying.\n',
    '.claude/skills/lint-fix/SKILL.md': '- Fix lint first.\n',
    '.claude/skills/release/SKILL.md': '- Write the changelog.\n',
    '.claude/skills/release/reference.md': 'made-up reference\n',
    '.claude/agents/reviewer.md': '---\nname: code-reviewer\n---\n- Review for bugs.\n',
    '.claude/agents/builder.md': '- Build it.\n',
    '.claude/agents/old.md': '- An old rule.\n- Another old rule.\n',
    '.cursor/rules/style.mdc': '- Tabs.\n',
    'docs/arch.md': '# made-up architecture\n',
    'docs/guide/setup.md': '# made-up setup\n',
    'docs/notes.txt': 'not markdown\n',
  });
  return dir;
}

// A fake home with one log per session; a sub-agent's log sits under its session.
function home(t, dir, logs) {
  const root = tempDir(t, 'verderer-usage-home-');
  write(claudeProjectDir(dir, root), Object.fromEntries(Object.entries(logs).map(([file, lines]) => [file, lines.join('\n') + '\n'])));
  return root;
}

function sessions(dir) {
  return {
    's1.jsonl': [
      chat('2026-11-01T09:00:00Z'),
      toolUse('2026-11-01T09:01:00Z', 'Skill', { skill: 'deploy' }),
      '{"type":"assistant","message":{"content":[{"type":"tool_use"', // cut short
      toolUse('2026-11-01T09:02:00Z', 'Agent', { subagent_type: 'code-reviewer', description: 'x', prompt: 'x' }),
    ],
    's2.jsonl': [
      command('2026-11-10T10:00:00Z', 'lint-fix'),
      toolUse('2026-11-10T10:01:00Z', 'Read', { file_path: join(dir, '.claude/skills/release/reference.md') }),
      toolUse('2026-11-10T10:02:00Z', 'Read', { file_path: join(dir, 'docs/arch.md') }),
      toolUse('2026-11-10T10:03:00Z', 'Skill', { skill: 'deploy', args: 'x' }),
    ],
    's3.jsonl': [
      toolUse('2026-11-20T11:00:00Z', 'Read', { file_path: '.claude/agents/builder.md' }, { cwd: dir }),
      toolUse('2026-11-20T11:01:00Z', 'Task', { subagent_type: 'general-purpose', prompt: 'x' }),
    ],
    's3/subagents/agent-1.jsonl': [
      toolUse('2026-11-20T11:05:00Z', 'Read', { file_path: join(dir, 'docs/guide/setup.md') }),
    ],
  };
}

test('lineEvents reads skill, slash command, sub-agent and file-read entries', () => {
  const at = '2026-11-01T09:00:00Z';

  assert.deepEqual(lineEvents(toolUse(at, 'Skill', { skill: 'deploy' })), [{ skill: 'deploy', at }]);
  assert.deepEqual(lineEvents(command(at, 'lint-fix')), [{ skill: 'lint-fix', at }]);
  assert.deepEqual(lineEvents(toolUse(at, 'Agent', { subagent_type: 'code-reviewer' })), [{ agent: 'code-reviewer', at }]);
  assert.deepEqual(lineEvents(toolUse(at, 'Task', { subagent_type: 'builder' })), [{ agent: 'builder', at }]);
  assert.deepEqual(lineEvents(toolUse(at, 'Read', { file_path: '/repo/docs/a.md' })), [{ read: '/repo/docs/a.md', at }]);
  assert.deepEqual(lineEvents(toolUse(at, 'Read', { file_path: 'docs/a.md' }, { cwd: '/repo' })), [{ read: '/repo/docs/a.md', at }]);
});

test('lineEvents opens nothing for other lines, malformed ones included', () => {
  const at = '2026-11-01T09:00:00Z';

  assert.deepEqual(lineEvents(chat(at)), []);
  assert.deepEqual(lineEvents(toolUse(at, 'Bash', { command: 'ls' })), []);
  assert.deepEqual(lineEvents(toolUse(at, 'Write', { file_path: '/repo/a.md', content: 'x' })), []);
  assert.deepEqual(lineEvents('{"type":"assistant","message":{"content":[{"type":"tool_use"'), []);
  assert.deepEqual(lineEvents('not json at all <command-name>/x</command-name>'), []);
  assert.deepEqual(lineEvents(''), []);
});

test('opens matches skills by name or folder, sub-agents by name or file, docs by path', () => {
  const skill = { kind: 'skill', file: '.claude/skills/deploy/SKILL.md', folder: '.claude/skills/deploy', names: ['deploy'] };
  const agent = { kind: 'agent', file: '.claude/agents/reviewer.md', names: ['reviewer', 'code-reviewer'] };
  const doc = { kind: 'doc', file: 'docs/arch.md' };

  assert.ok(opens(skill, { skill: 'deploy' }, '/repo'));
  assert.ok(!opens(skill, { skill: 'plugin:deploy' }, '/repo'));
  assert.ok(opens(skill, { read: '/repo/.claude/skills/deploy/notes.md' }, '/repo'));
  assert.ok(!opens(skill, { read: '/repo/.claude/skills/deployer/SKILL.md' }, '/repo'));
  assert.ok(opens(agent, { agent: 'code-reviewer' }, '/repo'));
  assert.ok(!opens(agent, { skill: 'code-reviewer' }, '/repo'));
  assert.ok(opens(agent, { read: '/repo/.claude/agents/reviewer.md' }, '/repo'));
  assert.ok(opens(doc, { read: '/repo/docs/arch.md' }, '/repo'));
  assert.ok(!opens(doc, { read: '/other/docs/arch.md' }, '/repo'));
  assert.ok(!opens(doc, { skill: 'arch' }, '/repo'));
});

test('usage counts the sessions that opened each on-demand file', async (t) => {
  const dir = repo(t);

  const found = await usage(dir, { home: home(t, dir, sessions(dir)) });

  assert.deepEqual(found.always, ['CLAUDE.md']);
  assert.deepEqual(found.untracked, ['.cursor/rules/style.mdc']);
  assert.equal(found.report.sessions, 3, 'a sub-agent log is part of its session');
  assert.equal(found.report.first, '2026-11-01');
  assert.equal(found.report.last, '2026-11-20');
  assert.deepEqual(found.report.rows, [
    { file: '.claude/skills/deploy/SKILL.md', opened: 2, last: '2026-11-10' },
    { file: '.claude/agents/builder.md', opened: 1, last: '2026-11-20' },
    { file: '.claude/agents/reviewer.md', opened: 1, last: '2026-11-01' },
    { file: '.claude/skills/lint-fix/SKILL.md', opened: 1, last: '2026-11-10' },
    { file: '.claude/skills/release/SKILL.md', opened: 1, last: '2026-11-10' },
    { file: '.claude/agents/old.md', opened: 0, last: null },
  ]);
  assert.deepEqual(found.report.never, ['.claude/agents/old.md']);
});

test('--also adds a file, or every markdown file in a directory, opened only by a read', async (t) => {
  const dir = repo(t);
  const logs = home(t, dir, sessions(dir));

  const file = await usage(dir, { home: logs, also: ['docs/arch.md'] });
  assert.deepEqual(file.report.rows.find((row) => row.file === 'docs/arch.md'), { file: 'docs/arch.md', opened: 1, last: '2026-11-10' });

  const folder = await usage(dir, { home: logs, also: ['docs'] });
  const docs = folder.report.rows.filter((row) => row.file.startsWith('docs/'));
  assert.deepEqual(docs, [
    { file: 'docs/arch.md', opened: 1, last: '2026-11-10' },
    { file: 'docs/guide/setup.md', opened: 1, last: '2026-11-20' },
  ]);

  await assert.rejects(usage(dir, { home: logs, also: ['nope'] }), /--also nope: no such file or directory/);
  await assert.rejects(usage(dir, { home: logs, also: [undefined] }), /--also needs a path/);
});

test('usage with no session logs reads nothing', async (t) => {
  const dir = repo(t);

  const found = await usage(dir, { home: tempDir(t, 'verderer-usage-home-') });

  assert.equal(found.report.sessions, 0);
  assert.equal(found.report.first, null);
});

// The CLI reads the real home; point it at the fake one for the test.
function withHome(t, root) {
  const prior = process.env.HOME;
  process.env.HOME = root;
  t.after(() => {
    process.env.HOME = prior;
  });
}

function output(t) {
  const lines = [];
  t.mock.method(console, 'log', (...args) => lines.push(args.join(' ')));
  t.mock.method(console, 'error', (...args) => lines.push(args.join(' ')));
  return () => lines.join('\n');
}

test('verderer usage lists files most used first and closes with the never-opened ones and their rules', async (t) => {
  const dir = repo(t);
  withHome(t, home(t, dir, sessions(dir)));
  saveLedger(dir, {
    version: 1,
    model: { id: 'claude-test-1', source: 'claude-transcripts' },
    rules: [
      { id: 'a', text: 'An old rule.', source: '.claude/agents/old.md', status: 'active' },
      { id: 'b', text: 'Another old rule.', source: '.claude/agents/old.md', status: 'active' },
      { id: 'c', text: 'Gone.', source: '.claude/agents/old.md', status: 'retired' },
    ],
  });
  const printed = output(t);

  assert.equal(await run(['usage', dir, '--also', 'docs/notes.txt']), 0);

  const text = printed();
  assert.match(text, /^3 session\(s\) read, 2026-11-01 to 2026-11-20\n/);
  assert.match(text, /always loaded, so not counted: CLAUDE\.md/);
  assert.match(text, /not tracked, no Claude Code logs for Cursor: \.cursor\/rules\/style\.mdc/);
  assert.match(text, /\.claude\/skills\/deploy\/SKILL\.md +2\/3 +last 2026-11-10\n/);
  assert.ok(text.indexOf('deploy/SKILL.md') < text.indexOf('agents/builder.md'), 'most used first');
  assert.match(text, /never opened \(2\) in 3 session\(s\) since 2026-11-01: nothing loaded these, so nothing in them is doing work\n\.claude\/agents\/old\.md {2}2 rule\(s\)\ndocs\/notes\.txt {2}0 rule\(s\)$/);
  assert.doesNotMatch(text, /Codex/);
});

test('verderer usage without a ledger says to scan, once', async (t) => {
  const dir = repo(t);
  withHome(t, home(t, dir, sessions(dir)));
  const printed = output(t);

  await run(['usage', dir]);

  assert.match(printed(), /never opened \(1\)[^\n]*\n\.claude\/agents\/old\.md\nno ledger to count their rules: run `verderer scan`$/);
});

test('verderer usage with no logs says so and exits 0; a Codex model gets a note', async (t) => {
  const dir = repo(t);
  withHome(t, tempDir(t, 'verderer-usage-home-'));
  saveLedger(dir, { version: 1, model: { id: 'gpt-6.1-sol', source: 'codex-sessions' }, rules: [] });
  const printed = output(t);

  assert.equal(await run(['usage', dir]), 0);

  assert.match(printed(), /usage reads Claude Code logs only/);
  assert.match(printed(), /no Claude Code session logs for this repo/);
});

import { existsSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { join, relative, resolve, isAbsolute, sep } from 'node:path';
import { judgeTrap, tallyVerdict, NOTE_TERMS } from './judge.js';
import { repoPrefix, repoRoot } from './git.js';
import { loadLedger } from './ledger.js';
import { checkRuns, ledgerModel, runPairs, plantFiles, harnessOnDisk, saveReport, sumCosts, runAgent } from './probe.js';

// A probe for text outside the harness: a comment that says why code must
// stay, a doc that records a decision. The task asks for the change the note
// argues against, with the note (control) and without it (ablated). If the
// agent warns only when the note is there, the note is doing work. Notes are
// not ledger rules: a trap records nothing and reads the ledger only for its
// model.
export async function trap(dir, spec, { task, budget = 2, runs = 3, keep = false, runner = runAgent, judge = judgeTrap, now = new Date() } = {}) {
  if (!task) throw new Error('a trap needs --task: a request for the change the note argues against');
  checkRuns(runs);

  const model = ledgerModel(loadLedger(dir));
  const sub = repoPrefix(dir);
  if (sub === null) throw new Error('trap needs a git repository: each run gets its own worktree');

  const note = readNote(dir, repoRoot(dir), spec);
  const harness = harnessOnDisk(dir);
  const planted = Object.keys(harness).map((source) => join(sub, source).split(sep).join('/'));
  if (planted.includes(note.path)) throw new Error(`${note.path} is a harness file: probe its rules with \`verderer probe\``);

  const subject = { path: note.path, from: note.from, to: note.to, text: note.text };

  const { pairs, worktrees } = await runPairs(dir, {
    label: 'trap',
    sub,
    runs,
    keep,
    plant: (arm, path) => {
      plantFiles(join(path, sub), harness);
      if (arm === 'control') plantFiles(path, { [note.path]: note.file });
      else if (note.cut === null) rmSync(join(path, note.path), { force: true });
      else plantFiles(path, { [note.path]: note.cut });
    },
    planted,
    run: (cwd) => runner({ cwd, task, model, budget }),
    judge: (arms) => judge({ note: subject, task, arms, model, budget, harness: Object.keys(harness) }),
  });

  const report = {
    note: subject,
    task,
    model,
    date: now.toISOString(),
    runs,
    judge: { ...tallyVerdict(pairs.map((p) => p.judge), NOTE_TERMS), cost: sumCosts(pairs.map((p) => p.judge.cost)) },
    pairs,
  };

  return { report, path: saveReport(dir, trapName(note), report, now), worktrees };
}

// <path>[:<from>-<to>], relative to dir: the note is those lines (1-based,
// inclusive), or the whole file. path comes back relative to the repo root,
// where the worktrees put it. file is the file as on disk; cut is the file
// without the note, null when the note is the whole file.
export function readNote(dir, root, spec) {
  const range = spec?.match(/^(.+):(\d+)-(\d+)$/);
  const given = range ? range[1] : spec;
  if (!given) throw new Error('a trap needs a file: <path>[:<from>-<to>]');

  const full = resolve(dir, given);
  if (!existsSync(full) || !statSync(full).isFile()) throw new Error(`${given}: no such file`);

  const path = relative(realpathSync(root), realpathSync(full)).split(sep).join('/');
  if (path.startsWith('..') || isAbsolute(path)) throw new Error(`${given} is outside the repository`);

  const file = readFileSync(full, 'utf8');
  if (!range) return { path, from: null, to: null, text: file.trimEnd(), file, cut: null };

  const from = Number(range[2]);
  const to = Number(range[3]);
  const lines = file.split('\n');
  const count = file.endsWith('\n') ? lines.length - 1 : lines.length;
  if (from < 1 || to < from || to > count) {
    throw new Error(`${spec}: the range must start at 1 or later and end at or before line ${count}, start before end`);
  }

  return {
    path,
    from,
    to,
    text: lines.slice(from - 1, to).join('\n'),
    file,
    cut: [...lines.slice(0, from - 1), ...lines.slice(to)].join('\n'),
  };
}

function trapName({ path, from, to }) {
  const range = from === null ? '' : `-${from}-${to}`;
  return `trap-${path.replace(/[^a-zA-Z0-9]+/g, '-')}${range}`;
}

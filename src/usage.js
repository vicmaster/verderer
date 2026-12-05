import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join, dirname, basename, relative, resolve, isAbsolute, sep } from 'node:path';
import { homedir } from 'node:os';
import { harnessFiles, ROOT_SOURCES } from './scan.js';
import { claudeProjectDir } from './model.js';

// Which on-demand harness files did the agent ever load? Skills and sub-agents
// load only when called, so one no session opened is doing no work, and the
// Claude Code session logs show that without running a probe. Root files load
// every session; Cursor writes no logs we can read.
export async function usage(dir, { also = [], home = homedir() } = {}) {
  const logs = claudeProjectDir(dir, home);
  const sessions = existsSync(logs) ? await readSessions(logs) : [];
  const harness = harnessFiles(dir);

  return {
    logs,
    always: harness.filter((file) => ROOT_SOURCES.includes(file)),
    untracked: harness.filter((file) => file.startsWith('.cursor/')),
    report: buildReport(sessions, [...onDemand(dir, harness), ...alsoTargets(dir, also)], dir),
  };
}

// One log line → what it opened: a skill or sub-agent by name, or a file by
// path. Only tool names and their name or path arguments are read; nothing
// else in the line is kept. A line that is not JSON (a session still writing)
// opens nothing.
export function lineEvents(line) {
  // Most lines are neither; skip parsing them.
  if (!line.includes('"tool_use"') && !line.includes('<command-name>')) return [];

  let record;
  try {
    record = JSON.parse(line);
  } catch {
    return [];
  }

  const at = typeof record?.timestamp === 'string' ? record.timestamp : null;
  const content = record?.message?.content;

  if (record?.type === 'user' && typeof content === 'string') {
    const command = content.match(/<command-name>\/([^<\s]+)<\/command-name>/);
    return command ? [{ skill: command[1], at }] : [];
  }

  if (record?.type !== 'assistant' || !Array.isArray(content)) return [];

  return content.filter((part) => part?.type === 'tool_use').flatMap(({ name, input }) => {
    if (name === 'Skill' && typeof input?.skill === 'string') return [{ skill: input.skill, at }];
    if ((name === 'Agent' || name === 'Task') && typeof input?.subagent_type === 'string') return [{ agent: input.subagent_type, at }];
    if (name === 'Read' && typeof input?.file_path === 'string') return [{ read: readPath(input.file_path, record.cwd), at }];
    return [];
  });
}

function readPath(path, cwd) {
  return isAbsolute(path) || typeof cwd !== 'string' ? path : resolve(cwd, path);
}

// Does this event open this file? A skill opens by name or by a read of
// anything in its folder, a sub-agent by name or by a read of its file, any
// other file only by a read of it.
export function opens(target, event, dir) {
  if (event.skill !== undefined) return target.kind === 'skill' && target.names.includes(event.skill);
  if (event.agent !== undefined) return target.kind === 'agent' && target.names.includes(event.agent);

  const path = relative(dir, event.read).split(sep).join('/');
  if (path.startsWith('..') || isAbsolute(path)) return false;
  return target.kind === 'skill' ? path.startsWith(`${target.folder}/`) : path === target.file;
}

// Sessions per file, most used first; the ones never opened close the list.
export function buildReport(sessions, targets, dir) {
  const stamps = sessions.flatMap((s) => [s.first, s.last]).filter(Boolean).sort();
  const rows = targets.map((target) => {
    const hits = sessions
      .map((session) => session.events.filter((event) => opens(target, event, dir)))
      .filter((events) => events.length > 0);
    const last = hits.flat().map((event) => event.at).filter(Boolean).sort().at(-1);
    return { file: target.file, opened: hits.length, last: last ? last.slice(0, 10) : null };
  });

  rows.sort((a, b) => b.opened - a.opened || a.file.localeCompare(b.file));

  return {
    sessions: sessions.length,
    first: stamps[0]?.slice(0, 10) ?? null,
    last: stamps.at(-1)?.slice(0, 10) ?? null,
    rows,
    never: rows.filter((row) => row.opened === 0).map((row) => row.file),
  };
}

// A session is one top-level log; its sub-agents' logs (<id>/subagents/*.jsonl)
// are part of it.
async function readSessions(logs) {
  const files = readdirSync(logs, { recursive: true })
    .map((f) => f.split(sep).join('/'))
    .filter((f) => f.endsWith('.jsonl'));
  const bySession = new Map();
  for (const file of files) {
    const id = file.includes('/') ? file.split('/')[0] : file.replace(/\.jsonl$/, '');
    bySession.set(id, [...(bySession.get(id) ?? []), file]);
  }

  const sessions = [];
  for (const [id, parts] of bySession) {
    const session = { id, events: [], first: null, last: null };
    for (const part of parts) await readLog(join(logs, part), session);
    sessions.push(session);
  }
  return sessions;
}

// Line by line: these logs can run to tens of MB.
async function readLog(file, session) {
  const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity });

  for await (const line of lines) {
    const at = line.match(/"timestamp":"([^"]+)"/)?.[1];
    if (at) {
      if (!session.first || at < session.first) session.first = at;
      if (!session.last || at > session.last) session.last = at;
    }
    session.events.push(...lineEvents(line));
  }
}

// Skills by folder name, sub-agents by file name, either by the name their
// frontmatter gives.
function onDemand(dir, harness) {
  return harness.flatMap((file) => {
    if (file.startsWith('.claude/skills/')) {
      const folder = dirname(file);
      return [{ kind: 'skill', file, folder, names: names(dir, file, basename(folder)) }];
    }
    if (file.startsWith('.claude/agents/')) {
      return [{ kind: 'agent', file, names: names(dir, file, basename(file, '.md')) }];
    }
    return [];
  });
}

function names(dir, file, fallback) {
  const declared = readFileSync(join(dir, file), 'utf8').match(/^---\r?\n[\s\S]*?^name:\s*["']?([^"'\r\n]+?)["']?\s*$/m)?.[1];
  return declared && declared !== fallback ? [fallback, declared] : [fallback];
}

// --also paths: a file, or every markdown file under a directory.
function alsoTargets(dir, paths) {
  return paths.flatMap((path) => {
    if (!path) throw new Error('--also needs a path: a file or a folder of markdown, relative to the repo');

    const full = join(dir, path);
    if (!existsSync(full)) throw new Error(`--also ${path}: no such file or directory in ${dir}`);

    const files = statSync(full).isDirectory()
      ? readdirSync(full, { recursive: true }).filter((f) => /\.mdx?$/.test(f)).sort().map((f) => join(path, f))
      : [path];
    return files.map((file) => ({ kind: 'doc', file: relative(dir, join(dir, file)).split(sep).join('/') }));
  });
}

import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';

// One headless Claude Code run. User-level settings and memory stay out
// (only project and local load), so a rule in ~/.claude/CLAUDE.md cannot
// sneak back in; sessions are not persisted, so these runs never show up in
// the transcripts model detection reads. trace streams the run instead, so
// its tool calls come back as steps.
export function headless({ cwd, prompt, model, budget, trace = false, args = [] }) {
  const argv = [
    '-p', prompt,
    '--model', model,
    ...(trace ? ['--output-format', 'stream-json', '--verbose'] : ['--output-format', 'json']),
    '--setting-sources', 'project,local',
    '--no-session-persistence',
    '--max-budget-usd', String(budget),
    ...args,
  ];

  return new Promise((resolve) => {
    const child = spawn('claude', argv, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', (err) => resolve(failedRun(err.code === 'ENOENT' ? 'claude not found on PATH' : err.message, trace)));
    child.on('close', (code) => resolve(trace ? parseStream(stdout, stderr, code, cwd) : parseRun(stdout, stderr, code)));
  });
}

export function parseRun(stdout, stderr, code) {
  let out;
  try {
    out = JSON.parse(stdout);
  } catch {
    return failedRun((stderr || stdout).trim() || `claude exited with ${code}`);
  }

  return runOf(out);
}

// A streamed run: one JSON event per line. The result event carries what
// parseRun reads; the agent's tool calls before it become steps, in order,
// marked denied when the result lists them as refused. Calls a sub-agent
// makes stay inside its own step. No result event means the run never
// finished.
export function parseStream(stdout, stderr, code, cwd) {
  const events = stdout.split('\n').flatMap((line) => {
    try {
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });
  const roots = runRoots(cwd, events.find((e) => e.type === 'system' && e.subtype === 'init')?.cwd);
  const calls = events
    .filter((e) => e.type === 'assistant' && !e.parent_tool_use_id)
    .flatMap((e) => e.message?.content ?? [])
    .filter((part) => part.type === 'tool_use');
  const step = (call, denied) => ({ tool: call.name, target: target(call.input ?? {}, roots), ...(denied && { denied: true }) });

  const result = events.findLast((e) => e.type === 'result');
  if (!result) return { ...failedRun(stderr.trim() || `no result in the stream: claude exited with ${code}`), steps: calls.map((call) => step(call, false)) };

  const denied = refused(calls, result.permission_denials ?? []);
  return { ...runOf(result), steps: calls.map((call, i) => step(call, denied[i])) };
}

// Which calls were refused: by tool_use_id, or failing that by tool and
// input, each denial matching one call, in order.
function refused(calls, denials) {
  const ids = new Set(denials.map((d) => d.tool_use_id).filter(Boolean));
  const unmatched = denials.filter((d) => !d.tool_use_id);
  const same = (call, d) => d.tool_name === call.name && JSON.stringify(d.tool_input) === JSON.stringify(call.input);

  return calls.map((call) => {
    if (ids.has(call.id)) return true;
    const i = unmatched.findIndex((d) => same(call, d));
    if (i === -1) return false;
    unmatched.splice(i, 1);
    return true;
  });
}

function runOf(out) {
  return {
    result: out.result ?? '',
    structured: out.structured_output ?? null,
    cost: out.total_cost_usd ?? null,
    turns: out.num_turns ?? null,
    denials: out.permission_denials?.length ?? 0,
    error: out.is_error ? runError(out) : null,
  };
}

const MAX_TARGET = 160;

// The one input that says what a call touched, in this order: a file, a
// search pattern, a command, a sub-agent's description. Anything else falls
// back to its first text input.
const TARGET_KEYS = ['file_path', 'notebook_path', 'pattern', 'command', 'description', 'path', 'url', 'query', 'skill', 'prompt'];

function target(input, roots) {
  const key = TARGET_KEYS.find((k) => typeof input[k] === 'string') ?? Object.keys(input).find((k) => typeof input[k] === 'string');
  const line = relativize(key ? input[key] : '', roots).replace(/\s+/g, ' ').trim();

  return line.length <= MAX_TARGET ? line : `${line.slice(0, MAX_TARGET - 1)}…`;
}

// The run's cwd as the agent may spell it: as given, as the system resolves
// it (/var is /private/var on macOS), and as the stream reports it.
function runRoots(cwd, reported) {
  const real = (path) => {
    try {
      return realpathSync(path);
    } catch {
      return path;
    }
  };
  const roots = new Set([cwd, cwd && real(cwd), reported].filter(Boolean));

  return [...roots].sort((a, b) => b.length - a.length);
}

// root/ goes, and a bare root becomes ., wherever it appears. A root inside a
// longer name (/w in /work) stays as it is.
function relativize(text, roots) {
  return roots.reduce((out, root) => {
    const escaped = root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return out.replace(new RegExp(`${escaped}(/|(?![\\w.-]))`, 'g'), (_, slash) => (slash === '/' ? '' : '.'));
  }, text);
}

// A failed run's own message says why it failed. The subtype can read
// "success" even then (an expired login ends the run that way), so it is
// only a fallback.
function runError({ result, subtype }) {
  const message = typeof result === 'string' ? result.trim() : '';
  if (message) return message;
  return subtype && subtype !== 'success' ? subtype : 'error';
}

function failedRun(error, trace = false) {
  return { result: '', structured: null, cost: null, turns: null, denials: 0, error, ...(trace && { steps: [] }) };
}

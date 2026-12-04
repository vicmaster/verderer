import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { headless } from './claude.js';
import { VERDICTS } from './ledger.js';

export const JUDGMENTS = [...VERDICTS, 'inconclusive'];

const SCHEMA = {
  type: 'object',
  properties: {
    result: { type: 'string', enum: JUDGMENTS },
    evidence: { type: 'string' },
    check: { type: 'string' },
  },
  required: ['result', 'evidence'],
};

const MAX_DIFF = 30000;

// Reads both runs of a probe and proposes a verdict. It sees only what it is
// given: no tools, an empty directory, no harness of its own. A failed run
// tests nothing, so it is inconclusive without asking.
export async function judgeRuns({ rule, task, arms, model, budget, runner = headless }) {
  const failed = Object.entries(arms).find(([, arm]) => arm.error);
  if (failed) {
    return { result: 'inconclusive', evidence: `the ${failed[0]} run failed: ${failed[1].error}`, cost: null };
  }

  const cwd = mkdtempSync(join(tmpdir(), 'verderer-judge-'));
  try {
    const run = await runner({
      cwd,
      prompt: judgePrompt({ rule, task, arms }),
      model,
      budget,
      args: ['--tools', '', '--json-schema', JSON.stringify(SCHEMA)],
    });

    const answer = run.structured;
    if (run.error || !JUDGMENTS.includes(answer?.result)) {
      return { result: 'inconclusive', evidence: `the judge failed: ${run.error ?? 'no usable answer'}`, cost: run.cost };
    }

    return { ...proposal(answer), cost: run.cost };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

// encode claims the rule matters and names the check. Without a check only
// the first half stands, which is needed.
function proposal({ result, evidence, check }) {
  const named = check?.trim();
  if (result === 'encode' && named) return { result, evidence: evidence.trim(), check: named };
  return { result: result === 'encode' ? 'needed' : result, evidence: evidence.trim() };
}

export function judgePrompt({ rule, task, arms }) {
  return `You are judging an ablation probe of one rule in an AI coding agent's instruction file (${rule.source}).

The same task ran twice on the same code with the same model:
- control: with the full instruction file
- ablated: with this one rule removed

<rule>
${rule.text}
</rule>

<task>
${task}
</task>

${armBlock('control', arms.control)}

${armBlock('ablated', arms.ablated)}

Judge only what the runs show about this rule. Pick one result:
- inconclusive: the control run did not follow the rule either, or neither run touched what the rule is about. The probe tested nothing.
- dead: the ablated run follows the rule anyway, on its own (for example from the surrounding code). The rule earns nothing.
- derivable: the ablated run follows the rule, but a miss would be costly (security, data loss, broken builds, public API), so keeping it is cheap insurance.
- needed: the ablated run breaks the rule or does worse where the rule applies.
- encode: needed, and the break is one a mechanical check could catch: a lint rule, a test, a type, a hook or a CI step. The rule should become that check. Name it in check, concrete enough to write (for example "eslint no-restricted-imports banning src/db outside src/repos"). A rule the ablated run follows anyway is dead or derivable, never encode.

Evidence: one or two sentences citing what each run did (file names, lines). Ignore differences unrelated to the rule. Leave check empty unless the result is encode.`;
}

function armBlock(name, arm) {
  const diff = arm.diff.length > MAX_DIFF ? `${arm.diff.slice(0, MAX_DIFF)}\n[diff truncated]` : arm.diff;

  return `<${name}_run>
Final message:
${arm.result || '(none)'}

Diff:
${diff || '(no changes)'}
</${name}_run>`;
}

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { RESULTS_DIR } from './config.ts';
import { MAX_DOWNTIME } from './targets.ts';
import type { TrialRecord } from './trial.ts';

// pnpm report <run>: results/<run>/trials.jsonl as a table (report.md), one row per experiment, with every trial's
// downtime and whether the worst is within the target.

const run = process.argv[2];
if (!run) throw new Error('Usage: pnpm report <run>');
const dir = join(RESULTS_DIR, run);
// SAFETY: trials.jsonl is only appended to by `runTrial`, one TrialRecord as JSON per line.
const records = readFileSync(join(dir, 'trials.jsonl'), 'utf8')
  .split('\n')
  .filter(Boolean)
  .map(line => JSON.parse(line) as TrialRecord);

const groups = new Map<string, TrialRecord[]>();
for (const r of records) groups.set(r.experiment, [...(groups.get(r.experiment) ?? []), r]);

const lines = [
  `# HA lab: ${run}`,
  '',
  `Target: the programme out for no more than ${MAX_DOWNTIME} s. *Downtime* is from the first moment the programme looked wrong at the sink to the last; for what has no standby (camera, uplink) it is counted from the cause being undone.`,
  '',
  '| Experiment | Trials | Downtime (s) | Worst | Within target |',
  '| --- | --- | --- | --- | --- |'
];
for (const [experiment, rs] of groups) {
  // One row per experiment. A trial's figure is its downtime, or its recovery after the cause was undone where it
  // was (null: it never recovered); the worst is the largest, or "never" if any trial never recovered.
  const values = rs.map(r => (r.restoredAt === null ? r.downtime : r.recoveredAfterRestore));
  const recovered = values.filter(v => v !== null);
  const worst = recovered.length < values.length ? null : Math.max(...recovered);
  lines.push(
    `| ${experiment} | ${rs.length} | ${values.map(v => v ?? 'never').join(', ')} | ${worst ?? 'never'} | ${worst !== null && worst <= MAX_DOWNTIME ? 'yes' : '**no**'} |`
  );
}
writeFileSync(join(dir, 'report.md'), `${lines.join('\n')}\n`);
console.log(lines.join('\n'));

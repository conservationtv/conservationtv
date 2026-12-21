// What dev/meter.mjs counted between two times: requests per path and per caller, their rate, time and size.
// `node dev/meter-report.mjs [fromEpochMs] [toEpochMs]` (default: everything).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const file = fileURLToPath(new URL('../.state/meter.jsonl', import.meta.url));
const [from = 0, to = Infinity] = process.argv.slice(2).map(Number);
const rows = readFileSync(file, 'utf8')
  .split('\n')
  .filter(Boolean)
  .map(line => JSON.parse(line))
  .filter(row => row.t >= from && row.t <= to && row.caller?.startsWith('device:'));
if (rows.length === 0) throw new Error('no device requests in that window');
const seconds = (Math.max(...rows.map(row => row.t)) - Math.min(...rows.map(row => row.t))) / 1000;
const callers = new Set(rows.map(row => row.caller));

function summary(group) {
  const ms = group.map(row => row.ms ?? 0).sort((a, b) => a - b);
  const sum = key => group.reduce((total, row) => total + (row[key] ?? 0), 0);
  return {
    requests: group.length,
    perAgentMinute: +((group.length / callers.size / seconds) * 60).toFixed(2),
    meanMs: +(sum('ms') / group.length).toFixed(1),
    p95Ms: +(ms[Math.floor(ms.length * 0.95)] ?? 0).toFixed(1),
    requestBytes: Math.round(sum('requestBytes') / group.length),
    responseBytes: Math.round(sum('responseBytes') / group.length)
  };
}

const by = key =>
  Object.fromEntries(Object.entries(Object.groupBy(rows, key)).map(([name, group]) => [name, summary(group)]));
console.log(`${rows.length} requests from ${callers.size} agents over ${seconds.toFixed(0)} s`);
console.table(by(row => `${row.method} ${row.path.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, ':id')} ${row.status ?? ''}`));
console.table(by(row => row.caller));

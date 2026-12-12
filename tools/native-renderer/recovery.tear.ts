import { choice, expect, host, test } from '@anomaly/tear/mbt';
import { plugin, prefix, streams } from './plugin';

type Action = { op: 'malformed' | 'switch' | 'resize' };
const source = host<ReturnType<typeof plugin>, Action>({
  async open() {
    const app = plugin();
    await app.send('create', 'camera', streams[0]);
    return app;
  },
  // A malformed update has one expected RPC error. Surface any other error, including a missing handle.
  async act(app, { op }) {
    const stream = op === 'malformed' ? 'invalid' : streams[Number(op === 'switch')];
    try {
      return await app.send('update', 'camera', stream, true, 320);
    } catch (e) {
      if (e instanceof Error && e.message.includes('invalid props')) return 'invalid';
      throw e;
    }
  },
  observe: app => app.send('update', 'camera', streams[0]),
  close: app => app.close()
});

type Hosts = { source: typeof source };
export default test<Action, undefined, Hosts>({
  id: 'native-recovery',
  hosts: { source },
  maxSteps: 10,
  concurrency: 3,
  choices: () => (['malformed', 'switch', 'resize'] as const).map(op => choice<Action>({ op })),
  act: (w, a) => {
    w.hosts.source.send(a);
  },
  reply(_w, { action }, result) {
    if (action.op === 'malformed') expect(result, 'reject-invalid').toEqual('invalid');
    if (action.op === 'switch') expect(result, 'request-replacement').toEqual({ recreate: true });
  },
  check(w) {
    expect(w.snapshots.source, 'original-still-readable').toEqual({
      input: { kind: 'live', props: { url: prefix + streams[0], video: true } }
    });
  }
});

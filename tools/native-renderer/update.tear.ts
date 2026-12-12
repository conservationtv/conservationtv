import { assert, choice, expect, host, test } from '@anomaly/tear/mbt';
import { plugin, prefix, streams } from './plugin';

type Action = { op: 'resize' | 'switch' | 'toggle'; video: boolean };
const source = host<ReturnType<typeof plugin>, Action>({
  open: () => plugin(),
  async act(app, { op, video }) {
    const handle = app.next();
    await app.send('create', handle, streams[0], video);
    const reply = await app.send(
      'update',
      handle,
      streams[Number(op === 'switch')],
      op === 'toggle' ? !video : video,
      320
    );
    await app.send('dispose', handle, streams[0]);
    const disposed = await app.send('update', handle, streams[0]).then(
      () => false,
      error => error instanceof Error && error.message.includes('No handle')
    );
    return { reply, disposed };
  },
  observe: () => null,
  close: app => app.close()
});

type Hosts = { source: typeof source };
export default test<Action, undefined, Hosts>({
  id: 'native-update',
  hosts: { source },
  maxSteps: 10,
  concurrency: 3,
  choices: () =>
    (['resize', 'switch', 'toggle'] as const).flatMap(op => [true, false].map(video => choice<Action>({ op, video }))),
  act: (w, a) => {
    w.hosts.source.send(a);
  },
  reply(_w, { action }, result) {
    // Tear delivers an untyped host reply. Check both phases before comparing the player update with the action.
    if (!(result instanceof Object && 'disposed' in result && 'reply' in result))
      throw new Error('Missing update result');
    const { reply, disposed } = result;
    assert(disposed, 'disposed-handle-rejected');
    if (action.op === 'resize') {
      expect(reply, 'retain-player').toEqual({
        input: { kind: 'live', props: { url: prefix + streams[0], video: action.video } }
      });
    } else {
      expect(reply, 'replace-player').toEqual({ recreate: true });
    }
  }
});

import { choice, expect, host, test } from '@anomaly/tear/mbt';
import { plugin, prefix, streams, type Input } from './plugin';

type Action = { op: 'create'; stream: string; video?: boolean };
const source = host<ReturnType<typeof plugin>, Action, Input | undefined, null>({
  open: ctx => plugin(ctx.bug),
  act: async (app, a) => (await app.send(a.op, app.next(), a.stream, a.video)).input,
  observe: () => null,
  close: app => app.close()
});

type Hosts = { source: typeof source };
export default test<Action, undefined, Hosts>({
  id: 'native-create',
  bug: 'wrong-path',
  hosts: { source },
  maxSteps: 10,
  concurrency: 3,
  choices: () =>
    streams.flatMap(stream => [undefined, false].map(video => choice<Action>({ op: 'create', stream, video }))),
  act: (w, a) => {
    w.hosts.source.send(a);
  },
  reply(_w, { action }, result) {
    expect(result, 'live-input').toEqual({
      kind: 'live',
      props: { url: prefix + action.stream, video: action.video ?? true }
    });
  }
});

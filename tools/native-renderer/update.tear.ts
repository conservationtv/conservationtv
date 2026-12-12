import {choice, expect, host, test} from '@anomaly/tear/mbt';
import {plugin, prefix, streams} from './plugin';

type Action = {op: 'resize' | 'switch' | 'toggle', video: boolean};
const source = host<ReturnType<typeof plugin>, Action>({
  open: () => plugin(),
  async act(app, {op, video}) {
    const handle = app.next();
    await app.send('create', handle, streams[0], video);
    const reply = await app.send('update', handle, streams[Number(op === 'switch')], op === 'toggle' ? !video : video, 320);
    await app.send('dispose', handle, streams[0]);
    return reply;
  },
  observe: () => null,
  close: app => app.close()
});

export default test<Action, undefined, {source: typeof source}>({
  id: 'native-update', hosts: {source}, maxSteps: 10, concurrency: 2,
  choices: () => (['resize', 'switch', 'toggle'] as const).flatMap(op =>
    [true, false].map(video => choice<Action>({op, video}))),
  act: (w, a) => { w.hosts.source.send(a); },
  reply(_w, {action}, result) {
    if (action.op === 'resize') {
      expect(result, 'retain-player').toEqual({input: {kind: 'live', props: {url: prefix + streams[0], video: action.video}}});
    } else {
      expect(result, 'replace-player').toEqual({recreate: true});
    }
  }
});

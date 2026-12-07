import { controller } from '@conservationtv/converge';
import { type CameraControl, CamerasSpecSchema } from './control.ts';
import { CameraProbeRuntime, ProbesSpecSchema } from './runtime.ts';

export {
  CameraControl,
  CameraHeld,
  CamerasSpecSchema,
  UnknownCamera,
  useCameraControl,
  withCameraControl,
  type CamerasSpec,
  type CamerasStatus
} from './control.ts';
export { GrantRefused, verifyGrant } from './grants.ts';
export { ProbesSpecSchema, type ProbesSpec, type ProbesStatus } from './runtime.ts';

export function probesController() {
  const probes = new CameraProbeRuntime();
  return controller({
    spec: ProbesSpecSchema,
    status: probes.status$,
    execute: spec => probes.apply(spec),
    finalize: () => probes.teardown(),
    dispose: () => probes.dispose()
  });
}

export function camerasController(control: CameraControl) {
  return controller({
    spec: CamerasSpecSchema,
    status: control.status$,
    execute: spec => control.apply(spec),
    finalize: () => control.teardown(),
    dispose: () => control.dispose()
  });
}

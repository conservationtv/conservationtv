import { StateSchema } from '@conservationtv/agent-sdk';

import type { CameraAgent, CameraHeard, CameraReport } from '@/components/cameras/control/store/camera-store';
import { streamFromAgent } from '@/lib/agent-connection';
import { serverSentEvents } from '@/lib/server-sent-events';
import type { CameraControlSession } from '@/queries/camera-control';

function reportOf(data: string): CameraReport | undefined {
  try {
    return StateSchema.parse(JSON.parse(data));
  } catch {
    return undefined;
  }
}

async function* heardFrom(
  organisationId: string,
  cameraId: string,
  session: CameraControlSession,
  signal: AbortSignal
): AsyncGenerator<CameraHeard> {
  const path = `/cameras/${encodeURIComponent(cameraId)}/events`;
  const response = await streamFromAgent(organisationId, session.agent.publicId, path, signal);
  if (!response.body) return;
  for await (const event of serverSentEvents(response.body, signal)) {
    const report = event.event === 'state' ? reportOf(event.data) : undefined;
    yield report === undefined ? { kind: 'sign' } : { kind: 'state', report };
  }
}

export function cameraListenerOf(organisationId: string, cameraId: string): CameraAgent['listen'] {
  return (session, signal) => heardFrom(organisationId, cameraId, session, signal);
}

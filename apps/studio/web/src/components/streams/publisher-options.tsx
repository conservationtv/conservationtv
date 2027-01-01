import type { FC } from 'react';
import type { Device } from '@conservationtv/studio-sdk';
import { NativeSelectOptGroup, NativeSelectOption } from '@conservationtv/ui/components/native-select';

/** The kinds of device that can send a delivery. A camera is a stream's source, never what sends it on. */
type PublisherKind = Exclude<Device['kind'], 'camera'>;

const kindLabels = { agent: 'Connectors', browser: 'Browsers' } satisfies Record<PublisherKind, string>;

/** The order the kinds are offered in: what usually sends a delivery first. */
const KINDS: PublisherKind[] = ['agent', 'browser'];

export interface PublisherOptionsProps {
  devices: Device[];
}

/**
 * The devices that could be pinned to send a delivery, as a select's options grouped by kind: any agent or browser may
 * be, and no camera (the API refuses one), so every form that chooses a publisher offers the same ones. The choice of
 * none is the caller's own first option.
 */
export const PublisherOptions: FC<PublisherOptionsProps> = ({ devices }) => {
  return KINDS.map(kind => {
    const ofKind = devices.filter(device => device.kind === kind);
    if (ofKind.length === 0) return null;
    return (
      <NativeSelectOptGroup key={kind} label={kindLabels[kind]}>
        {ofKind.map(device => (
          <NativeSelectOption key={device.id} value={device.id}>
            {device.name}
          </NativeSelectOption>
        ))}
      </NativeSelectOptGroup>
    );
  });
};

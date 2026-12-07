import type { Device, Exposure, Stream } from '@conservationtv/studio-sdk';

import { exposureSubjectId } from '@/components/devices/subjects';
import type { ListedGateway } from '@/components/gateways/gateways';

export interface Publication {
  stream: Stream;
  exposure: Exposure;
  /** Where it is published: undefined if the gateway is gone. */
  gateway: ListedGateway | undefined;
  subjectId: string;
}

export interface Publisher {
  deviceId: string;
  /** Undefined if the device is gone. */
  device: Device | undefined;
  publications: Publication[];
}

/** What the lists are read from. */
export interface PublisherInputs {
  streams: Stream[];
  devices: Device[];
  gateways: ListedGateway[];
}

/** Every exposure with a publisher, grouped by publishing device, in the order the devices were made. */
export function publishersOf({ streams, devices, gateways }: PublisherInputs): Publisher[] {
  const publications = streams.flatMap(stream =>
    stream.exposures.flatMap(exposure => {
      if (exposure.publisherDeviceId === null) return [];
      const gateway = gateways.find(candidate => candidate.id === exposure.gatewayId);
      const subjectId = exposureSubjectId(exposure.id);
      return [{ deviceId: exposure.publisherDeviceId, publication: { stream, exposure, gateway, subjectId } }];
    })
  );
  const deviceIds = [...new Set(publications.map(entry => entry.deviceId))];
  const order = (deviceId: string) => {
    const index = devices.findIndex(device => device.id === deviceId);
    return index === -1 ? devices.length : index;
  };
  return deviceIds
    .toSorted((a, b) => order(a) - order(b))
    .map(deviceId => ({
      deviceId,
      device: devices.find(device => device.id === deviceId),
      publications: publications.filter(entry => entry.deviceId === deviceId).map(entry => entry.publication)
    }));
}

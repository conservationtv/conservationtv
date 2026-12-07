export const DEVICE_KINDS = ['agent', 'camera', 'browser'] as const;
export type DeviceKind = (typeof DEVICE_KINDS)[number];

export const CAMERA_STATES = ['enabled', 'locked', 'disabled'] as const;
export type CameraState = (typeof CAMERA_STATES)[number];

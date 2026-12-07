import { useEffect, type FC } from 'react';

import { useCameraStore } from '@/components/cameras/control/store/camera-store';

/**
 * Follows the camera being controlled through its agent for as long as it is rendered: starts the session's link
 * when it mounts, and stops it, letting go of the stream and calling off its timers, when it is taken away. Shows
 * nothing.
 */
export const CameraFollowing: FC = () => {
  const store = useCameraStore();
  useEffect(() => {
    store.trigger.started();
    return () => store.trigger.stopped();
  }, [store]);
  return null;
};

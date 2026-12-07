import { Suspense, useEffect, useState, type FC, type ReactNode } from 'react';

import { useCameraCapabilities } from '@/components/cameras/control/camera-capabilities';
import { useCameraControlSession } from '@/components/cameras/control/camera-control-context';
import {
  createDriveStore,
  DriveStoreContext,
  useDriveStore,
  type DriveCamera
} from '@/components/cameras/control/drive/camera-drive-context';
import {
  lockedBy,
  positionOf,
  useCameraStore,
  type CameraStore
} from '@/components/cameras/control/store/camera-store';

// Driving a camera by hand, whatever it is driven with: the drag on its picture, the joystick, the zoom lever and
// slider, a held button, the arrow keys and a gamepad. Which of them is listened to, what the camera is sent and when,
// and how it took it are all the drive store's (camera-drive-context.ts), which keeps the loop's turning and the
// window's blur listener as effects of its own. All that is here is the part that makes the store, and the part that
// starts and stops its loop. If this browser vanishes mid-move, the camera's agent stops it by its own timeout.

function cameraSightOf(camera: CameraStore): DriveCamera {
  const state = camera.getSnapshot().context;
  const position = positionOf(state);
  return { locked: lockedBy(state) !== null, zoom: position?.zoom };
}

export interface CameraDrivingProps {
  children: ReactNode;
}

/**
 * Drives the camera for the parts beneath it, for as long as it is rendered: they say what they ask for, and the
 * store sends the camera there, through the control session. Its loop waits for the camera's agent to say what the
 * camera can do, and never turns for one that can't be driven.
 */
export const CameraDriving: FC<CameraDrivingProps> = ({ children }) => {
  const control = useCameraControlSession();
  const camera = useCameraStore();
  const run = control.run;
  const [store] = useState(() => createDriveStore({ send: run, camera: () => cameraSightOf(camera) }));
  return (
    <DriveStoreContext value={store}>
      {children}
      <Suspense fallback={null}>
        <DriveLoop />
      </Suspense>
    </DriveStoreContext>
  );
};

const DriveLoop: FC = () => {
  const capabilities = useCameraCapabilities();
  const store = useDriveStore();
  useEffect(() => {
    store.trigger.started({ capabilities });
    return () => store.trigger.stopped();
  }, [store, capabilities]);
  return null;
};

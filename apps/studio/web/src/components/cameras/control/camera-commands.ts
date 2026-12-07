import { useMutation } from '@tanstack/react-query';
import type { CameraPosition } from '@conservationtv/cameras';

import { useCameraControlSession } from '@/components/cameras/control/camera-control-context';
import { useOrganisationId } from '@/hooks/use-organisation';
import { presetActionMutationKey } from '@/queries/cameras';

/**
 * Tell the camera being controlled to do something. A `drive` keeps the camera moving only while it is sent again,
 * which the loop in camera-drive-context.ts does: a control never sends one itself.
 */
export function useCameraCommand() {
  const control = useCameraControlSession();
  return useMutation({ mutationFn: control.run });
}

export function useGoToPreset() {
  const organisationId = useOrganisationId();
  const control = useCameraControlSession();
  return useMutation({
    mutationKey: presetActionMutationKey(organisationId, control.cameraId),
    mutationFn: (position: CameraPosition) => control.run({ kind: 'moveTo', ...position })
  });
}

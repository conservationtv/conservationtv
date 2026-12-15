import { useState, type FC } from 'react';
import { useForm } from '@tanstack/react-form';
import { useSuspenseQuery } from '@tanstack/react-query';
import type { Camera } from '@conservationtv/studio-sdk';
import { Button } from '@conservationtv/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@conservationtv/ui/components/dialog';
import { cn } from '@conservationtv/ui/lib/utils';
import { FieldGroup, FieldSeparator } from '@conservationtv/ui/components/field';

import {
  AxisHostField,
  AxisResolutionsField,
  AxisRtspPortField,
  CameraDriverField,
  CameraStateField,
  RtspUrlField
} from '@/components/cameras/camera-fields';
import { FoundCameras } from '@/components/cameras/found-cameras';
import { FormError } from '@/components/common/form-error';
import { NetworkOptions } from '@/components/devices/network-options';
import { NewCameraSchema, type NewCameraInput } from '@/forms/schemas';
import { SelectField } from '@/forms/select-field';
import { TextField } from '@/forms/text-field';
import { useDialog } from '@/hooks/use-dialog';
import { useOrganisationId } from '@/hooks/use-organisation';
import { useCreateCamera } from '@/queries/cameras';
import { foundCameraKey, type FoundCamera } from '@/queries/neighbours';
import { networkListQueryOptions } from '@/queries/networks';

/**
 * What a found camera is called here: the name it gives itself, unless that is still the one it came with (its model,
 * then its serial number), when its model is plainer.
 */
function nameOf({ device }: FoundCamera): string {
  const { name, model, serialNumber, address } = device;
  const factoryName = name !== undefined && serialNumber !== undefined && name.endsWith(` - ${serialNumber}`);
  if (factoryName) return model ?? name.slice(0, -` - ${serialNumber}`.length);
  return name ?? model ?? `Camera at ${address}`;
}

/** The found camera last picked: its `foundCameraKey`, and the name it filled in. */
interface PickedCamera {
  key: string;
  name: string;
}

export interface AddCameraDialogProps {
  /** Called with the camera once it is made, before the dialog closes back to the page beneath it. */
  onAdded?: (camera: Camera) => void;
}

/**
 * Adds a camera: its name and network, how it is reached by its driver, the credentials it takes, and whether it feeds
 * its streams straight away. A camera the organisation's agents find on their networks can be picked to fill in its
 * name, network, address and RTSP port. It is a route's dialog: open from the start, and closing back to the page beneath it, once
 * the camera is made or the dialog is dismissed.
 */
export const AddCameraDialog: FC<AddCameraDialogProps> = ({ onAdded }) => {
  const organisationId = useOrganisationId();
  const { data: networks } = useSuspenseQuery(networkListQueryOptions(organisationId));
  const create = useCreateCamera(organisationId);
  const defaultValues: NewCameraInput = {
    name: '',
    networkId: networks[0]?.id ?? '',
    driver: 'axis',
    host: '',
    rtspPort: '',
    resolutions: '',
    url: '',
    username: '',
    password: '',
    state: 'enabled'
  };
  const form = useForm({
    defaultValues,
    validators: { onSubmit: NewCameraSchema },
    onSubmit: ({ value }) => dialog.mutate(NewCameraSchema.parse(value), { onSuccess: camera => onAdded?.(camera) })
  });
  const dialog = useDialog(create, { closeTo: '..' });
  const [picked, setPicked] = useState<PickedCamera>();
  const pick = (camera: FoundCamera) => {
    const name = nameOf(camera);
    const host = new URL(camera.device.webUrl).origin;
    // A name typed in is kept; one filled in by an earlier pick isn't.
    const typedName = form.getFieldValue('name');
    if (typedName.trim() === '' || typedName === picked?.name) form.setFieldValue('name', name);
    form.setFieldValue('networkId', camera.networkId);
    form.setFieldValue('driver', 'axis');
    form.setFieldValue('host', host);
    // Its RTSP port as it said it, left empty for the default, 554, or when it didn't say.
    const { rtspPort } = camera.device;
    form.setFieldValue('rtspPort', rtspPort === undefined || rtspPort === 554 ? '' : String(rtspPort));
    setPicked({ key: foundCameraKey(camera), name });
  };
  return (
    <Dialog {...dialog.props}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg">
        <form
          onSubmit={event => {
            event.preventDefault();
            form.handleSubmit();
          }}
        >
          <DialogHeader>
            <DialogTitle>Add a camera</DialogTitle>
            <DialogDescription>
              The active agent on its network pulls from it, by the address you give here. Its stream is made with it,
              delivered on its network and to conservation.tv.
            </DialogDescription>
          </DialogHeader>
          <FieldGroup className="py-4">
            <FoundCameras onPick={pick} picked={picked?.key} />
            <form.Field name="name">
              {field => <TextField field={field} label="Name" placeholder="Hide camera" autoComplete="off" />}
            </form.Field>
            {/* Most organisations have one network, which the camera is then on: there is nothing to choose. */}
            <div className={cn('grid gap-4', networks.length > 1 && 'grid-cols-2')}>
              {networks.length > 1 && (
                <form.Field name="networkId">
                  {field => (
                    <SelectField field={field} label="Network">
                      <NetworkOptions networks={networks} />
                    </SelectField>
                  )}
                </form.Field>
              )}
              <form.Field name="state">{field => <CameraStateField field={field} />}</form.Field>
            </div>
            <form.Field name="driver">{field => <CameraDriverField field={field} />}</form.Field>
            <form.Subscribe selector={state => state.values.driver}>
              {driver =>
                driver === 'axis' ? (
                  <>
                    <form.Field name="host">{field => <AxisHostField field={field} />}</form.Field>
                    <div className="grid grid-cols-[1fr_2fr] items-start gap-4">
                      <form.Field name="rtspPort">{field => <AxisRtspPortField field={field} />}</form.Field>
                      <form.Field name="resolutions">{field => <AxisResolutionsField field={field} />}</form.Field>
                    </div>
                  </>
                ) : (
                  <form.Field name="url">{field => <RtspUrlField field={field} />}</form.Field>
                )
              }
            </form.Subscribe>
            <FieldSeparator>Credentials, if it asks for them</FieldSeparator>
            <div className="grid grid-cols-2 gap-4">
              <form.Field name="username">
                {field => <TextField field={field} label="Username" autoComplete="off" spellCheck={false} />}
              </form.Field>
              <form.Field name="password">
                {field => <TextField field={field} label="Password" type="password" autoComplete="new-password" />}
              </form.Field>
            </div>
            <FormError error={create.error} />
          </FieldGroup>
          <DialogFooter>
            <Button type="submit" loading={create.isPending}>
              Add camera
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
};

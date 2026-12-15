import type { FC, ReactNode } from 'react';
import { useForm } from '@tanstack/react-form';
import { useNavigate } from 'react-router';
import { Button } from '@conservationtv/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@conservationtv/ui/components/dialog';
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
  FieldTitle
} from '@conservationtv/ui/components/field';
import { RadioGroup, RadioGroupItem } from '@conservationtv/ui/components/radio-group';

import type { Route } from './+types/show-new';
import { FormError } from '@/components/common/form-error';
import { NewShowSchema, OrientationSchema, type NewShowInput, type Orientation } from '@/forms/schemas';
import { TextField } from '@/forms/text-field';
import { useDialog } from '@/hooks/use-dialog';
import { useOrganisationId } from '@/hooks/use-organisation';
import { useCreateShow } from '@/queries/shows';

export const meta: Route.MetaFunction = () => [{ title: 'New show · conservation.tv studio' }];

/**
 * Making a show by name and orientation, as a dialog over the shows page at `shows/new`: landscape, or portrait for
 * vertical video, which it keeps for good. Once it is made, its page opens in the dialog's place.
 */
const ShowNewRoute: FC = () => {
  const organisationId = useOrganisationId();
  const navigate = useNavigate();
  const create = useCreateShow(organisationId);
  const defaultValues: NewShowInput = { name: '', orientation: 'landscape' };
  const form = useForm({
    defaultValues,
    validators: { onSubmit: NewShowSchema },
    onSubmit: ({ value }) =>
      // Not dialog.mutate: closing first would step back once the animation ends, which can overtake the navigation
      // to the show while its page's module loads. The dialog stays open until that page replaces it.
      create.mutate(NewShowSchema.parse(value), {
        onSuccess: show => navigate(`../${show.id}`, { relative: 'path', replace: true })
      })
  });
  const dialog = useDialog(create, { closeTo: '..' });
  return (
    <Dialog {...dialog.props}>
      <DialogContent>
        <form
          onSubmit={event => {
            event.preventDefault();
            form.handleSubmit();
          }}
        >
          <DialogHeader>
            <DialogTitle>New show</DialogTitle>
            <DialogDescription>
              It is on screen once it is composed, on its page. It goes out through each output you have follow it.
            </DialogDescription>
          </DialogHeader>
          <FieldGroup className="py-4">
            <form.Field name="name">
              {field => <TextField field={field} label="Name" placeholder="Waterhole, evenings" autoComplete="off" />}
            </form.Field>
            <form.Field name="orientation">
              {field => (
                <FieldSet>
                  <FieldLegend variant="label">Orientation</FieldLegend>
                  <FieldDescription>
                    Its canvas, and so its layouts. It can’t be changed once it is made.
                  </FieldDescription>
                  <RadioGroup
                    className="grid-cols-1 sm:grid-cols-2"
                    value={field.state.value}
                    onValueChange={value => field.handleChange(OrientationSchema.parse(value))}
                  >
                    <OrientationCard value="landscape" title="Landscape">
                      1920×1080, for Twitch and YouTube.
                    </OrientationCard>
                    <OrientationCard value="portrait" title="Portrait">
                      1080×1920, for vertical video: Shorts, TikTok and Reels.
                    </OrientationCard>
                  </RadioGroup>
                </FieldSet>
              )}
            </form.Field>
            <FormError error={create.error} />
          </FieldGroup>
          <DialogFooter>
            <Button type="submit" loading={create.isPending}>
              Create show
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
};

interface OrientationCardProps {
  value: Orientation;
  title: string;
  children: ReactNode;
}

/** One orientation, as a card: its name over a line about it, with its radio at the corner. */
const OrientationCard: FC<OrientationCardProps> = ({ value, title, children }) => {
  return (
    <FieldLabel htmlFor={`orientation-${value}`}>
      <Field orientation="horizontal" className="p-3!">
        <FieldContent>
          <FieldTitle className="text-custom-13">{title}</FieldTitle>
          <FieldDescription>{children}</FieldDescription>
        </FieldContent>
        <RadioGroupItem value={value} id={`orientation-${value}`} />
      </Field>
    </FieldLabel>
  );
};

export default ShowNewRoute;

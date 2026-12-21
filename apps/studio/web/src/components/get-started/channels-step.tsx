import type { FC } from 'react';
import { useForm } from '@tanstack/react-form';
import { useSuspenseQuery } from '@tanstack/react-query';
import { ArrowRightIcon, BroadcastIcon, TwitchLogoIcon } from '@phosphor-icons/react';
import { Button } from '@conservationtv/ui/components/button';
import { FieldGroup } from '@conservationtv/ui/components/field';
import {
  Item,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemMedia,
  ItemTitle
} from '@conservationtv/ui/components/item';

import { FormError } from '@/components/common/form-error';
import {
  ChoiceBox,
  ChoiceBoxes,
  ChoiceDescription,
  ChoiceTitle,
  NeedHelp,
  StepActions,
  StepIntro
} from '@/components/get-started/get-started-parts';
import { RtmpChannelSchema, type RtmpChannelInput } from '@/forms/schemas';
import { TextField } from '@/forms/text-field';
import { useOrganisationId } from '@/hooks/use-organisation';
import { channelListQueryOptions, useConnectTwitch, useCreateRtmpChannel } from '@/queries/channels';

export interface ChannelsStepProps {
  onContinue: () => void;
}

/**
 * The third step: where the show goes out to. Twitch is connected on Twitch, which comes back to the channels page,
 * where getting started is a step away; any other service by its RTMP server and stream key. Publishing sends the show
 * to every channel there is, so nothing more is chosen here. It can be left for later.
 */
export const ChannelsStep: FC<ChannelsStepProps> = ({ onContinue }) => {
  const organisationId = useOrganisationId();
  const { data } = useSuspenseQuery(channelListQueryOptions(organisationId));
  const { channels } = data;
  return (
    <div className="flex flex-col gap-6">
      <StepIntro title="Connect channels">
        <p>
          Channels are where your stream goes out to: a Twitch channel, YouTube, or any service that takes RTMP. The
          show goes out to each one you connect here.
        </p>
      </StepIntro>
      <ChoiceBoxes className="md:grid-cols-[1fr_1fr]">
        <TwitchChoice />
        <RtmpChoice />
      </ChoiceBoxes>
      {channels.length > 0 && (
        <ItemGroup className="gap-2">
          {channels.map(channel => (
            <Item key={channel.id} variant="outline" size="sm">
              <ItemMedia variant="icon">{channel.kind === 'twitch' ? <TwitchLogoIcon /> : <BroadcastIcon />}</ItemMedia>
              <ItemContent>
                <ItemTitle>{channel.name}</ItemTitle>
                <ItemDescription>
                  {channel.kind === 'twitch' && channel.externalLogin
                    ? `twitch.tv/${channel.externalLogin}`
                    : 'RTMP destination'}
                </ItemDescription>
              </ItemContent>
            </Item>
          ))}
        </ItemGroup>
      )}
      <NeedHelp />
      <StepActions>
        <Button onClick={onContinue} variant={channels.length > 0 ? 'default' : 'outline'}>
          {channels.length > 0 ? 'Continue' : 'Skip for now'}
          <ArrowRightIcon />
        </Button>
      </StepActions>
    </div>
  );
};

/** Connecting a Twitch channel, on Twitch. */
const TwitchChoice: FC = () => {
  const organisationId = useOrganisationId();
  const connect = useConnectTwitch(organisationId);
  return (
    <ChoiceBox primary>
      <ChoiceTitle>
        <TwitchLogoIcon className="size-4" />
        Twitch
      </ChoiceTitle>
      <ChoiceDescription>
        Sign in on Twitch and approve conservation.tv. Its chat can then move the cameras and change the layout too.
      </ChoiceDescription>
      <div className="flex flex-col items-start gap-1">
        <Button loading={connect.isPending} onClick={() => connect.mutate()}>
          <TwitchLogoIcon />
          Connect Twitch
        </Button>
        <FormError error={connect.error} />
      </div>
    </ChoiceBox>
  );
};

/** Any RTMP(S) destination, by the server URL and stream key from the service's streaming settings. */
const RtmpChoice: FC = () => {
  const organisationId = useOrganisationId();
  const create = useCreateRtmpChannel(organisationId);
  const defaultValues: RtmpChannelInput = { name: '', url: '', key: '' };
  const form = useForm({
    defaultValues,
    validators: { onSubmit: RtmpChannelSchema },
    onSubmit: ({ value, formApi }) =>
      create.mutate(RtmpChannelSchema.parse(value), { onSuccess: () => formApi.reset() })
  });
  return (
    <ChoiceBox>
      <ChoiceTitle>
        <BroadcastIcon className="size-4" />
        YouTube, or another service
      </ChoiceTitle>
      <ChoiceDescription>
        The server URL and stream key from its streaming settings. The key is kept encrypted and isn’t shown again.
      </ChoiceDescription>
      <form
        onSubmit={event => {
          event.preventDefault();
          form.handleSubmit();
        }}
      >
        <FieldGroup className="gap-3">
          <form.Field name="name">
            {field => <TextField field={field} label="Name" placeholder="YouTube" autoComplete="off" />}
          </form.Field>
          <form.Field name="url">
            {field => (
              <TextField
                field={field}
                label="Server URL"
                placeholder="rtmps://a.rtmp.youtube.com/live2"
                autoComplete="off"
                spellCheck={false}
              />
            )}
          </form.Field>
          <form.Field name="key">
            {field => (
              <TextField field={field} label="Stream key" type="password" autoComplete="off" spellCheck={false} />
            )}
          </form.Field>
          <FormError error={create.error} />
          <div>
            <Button type="submit" variant="outline" loading={create.isPending}>
              Add destination
            </Button>
          </div>
        </FieldGroup>
      </form>
    </ChoiceBox>
  );
};

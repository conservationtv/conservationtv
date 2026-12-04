import { isProtocol, protocolLabelOf, type Protocol } from '@conservationtv/protocols';
import type { Encoder } from '@conservationtv/studio-sdk';
import { Suspense, useState, type FC } from 'react';
import { Button } from '@conservationtv/ui/components/button';
import { Item, ItemContent, ItemDescription, ItemGroup, ItemTitle } from '@conservationtv/ui/components/item';

import { CopyButton } from '@/components/common/copy-button';
import { FormError } from '@/components/common/form-error';
import { Section, SectionDescription, SectionHeader, SectionHeading, SectionTitle } from '@/components/common/page';
import { PlaceField } from '@/components/go-live/place-field';
import { RelayField } from '@/components/streams/relay-field';
import { useOrganisationId } from '@/hooks/use-organisation';
import { conflictAs } from '@/lib/conflict';
import { useEnsureEncoder, useReplaceStreamKey } from '@/queries/publishing';

// Publishing a stream with no source of its own from an encoder that only takes a URL, such as OBS or a phone's
// streaming app (docs/shows.md, Going live): where to send it, and the stream's key, which lasts until it is
// replaced; or, through an IRLrelays relay named for it, the relay's own addresses, which need no key. Shown only on
// asking, to those who may hold the key; the API refuses anyone else.

export interface EncoderSettingsProps {
  streamId: string;
}

/**
 * Where an encoder takes a protocol, for those one has a service of its own for: the rest are named alone. What to
 * paste is the API's to say (`fields`), so a protocol the studio has no words for still lays out.
 */
const ENCODER_SERVICES = new Map<Protocol, string>([
  ['rtmps', 'OBS: “Custom…” service'],
  ['rtmp', 'on site; OBS: “Custom…” service'],
  ['webrtc', 'WHIP; OBS: “WHIP” service'],
  ['srt', 'OBS: “Custom…” service'],
  ['srtla', 'bonded; Moblin, IRL Pro, BELABOX']
]);

/** Through a relay, which is on the internet, RTMP is not the on-site choice. */
const RELAYED_SERVICES = new Map<Protocol, string>([...ENCODER_SERVICES, ['rtmp', 'OBS: “Custom…” service']]);

/** What a protocol is called to its person, and where an encoder takes it; through a relay, as the relay takes it. */
function protocolName(protocol: string, relayed: boolean): string {
  const label = protocolLabelOf(protocol);
  const services = relayed ? RELAYED_SERVICES : ENCODER_SERVICES;
  const service = isProtocol(protocol) ? services.get(protocol) : undefined;
  return service === undefined ? label : `${label} (${service})`;
}

/** Why the API refuses a relay (`in_use`), which it says only as a conflict. */
const RELAY_IN_USE =
  'That relay already carries another stream. A relay carries one at a time: remove that stream’s delivery to it first.';

/** Where an encoder publishes by one protocol, as the API gives it. */
type Server = Encoder['servers'][number];

/** The stream's encoder settings, asked for on a press: where it is, then what to paste, and replacing the key. */
export const EncoderSettings: FC<EncoderSettingsProps> = ({ streamId }) => {
  const organisationId = useOrganisationId();
  const ensure = useEnsureEncoder(organisationId, streamId);
  const replace = useReplaceStreamKey(organisationId, streamId);
  const [networkId, setNetworkId] = useState<string | null>(null);
  const [relayId, setRelayId] = useState<string | null>(null);
  const place = { networkId, gatewayId: relayId ?? undefined };
  const relayed = relayId !== null;
  const settings = ensure.data;
  return (
    <Section>
      <SectionHeader>
        <SectionHeading>
          <SectionTitle>Encoder</SectionTitle>
          <SectionDescription>
            Publish it from OBS or a phone’s streaming app: paste the server and stream key into it. The key lasts until
            it is replaced, so keep it secret.
          </SectionDescription>
        </SectionHeading>
      </SectionHeader>
      <Suspense fallback={null}>
        <RelayField
          id={`${streamId}-encoder-relay`}
          value={relayId ?? ''}
          onChange={event => {
            setRelayId(event.target.value === '' ? null : event.target.value);
            ensure.reset();
          }}
        >
          Send it through a relay?
        </RelayField>
        {!relayed && (
          <PlaceField
            id={`${streamId}-encoder-place`}
            value={networkId ?? ''}
            onChange={event => {
              setNetworkId(event.target.value === '' ? null : event.target.value);
              ensure.reset();
            }}
          >
            Where is the encoder?
          </PlaceField>
        )}
      </Suspense>
      {settings === undefined ? (
        <Button className="self-start" loading={ensure.isPending} onClick={() => ensure.mutate(place)}>
          Show encoder settings
        </Button>
      ) : (
        <>
          <ItemGroup className="gap-2">
            {settings.servers.map(server => (
              <EncoderServer key={server.protocol} server={server} relayed={relayed} />
            ))}
          </ItemGroup>
          {/* A relay's addresses carry what admits them: the stream's key is not one of them. */}
          {!relayed && (
            <>
              <Button
                variant="outline"
                className="self-start"
                loading={replace.isPending || ensure.isPending}
                onClick={async () => {
                  await replace.mutateAsync();
                  ensure.mutate(place);
                }}
              >
                Replace key
              </Button>
              <p className="text-custom-12 text-muted-foreground">
                Replacing the key refuses an encoder with the old one from its next connection, within about half a
                minute.
              </p>
            </>
          )}
        </>
      )}
      <FormError error={relayed ? conflictAs(ensure.error, RELAY_IN_USE) : (ensure.error ?? replace.error)} />
    </Section>
  );
};

interface EncoderServerProps {
  server: Server;
  /** Whether it is a relay's address, rather than one of the organisation's own gateways'. */
  relayed: boolean;
}

/**
 * What to paste for one protocol: each value the API names, in the order an encoder asks for them (a server and a
 * stream key apart for OBS's RTMP, an endpoint and a bearer token for WHIP, a stream ID and a passphrase for SRT),
 * secrets hidden until shown; or the whole URL, for a protocol it names none for.
 */
const EncoderServer: FC<EncoderServerProps> = ({ server, relayed }) => (
  <Item variant="outline" className="items-start">
    <ItemContent className="min-w-0 gap-2">
      <ItemTitle>{protocolName(server.protocol, relayed)}</ItemTitle>
      {server.fields.length === 0 ? (
        <EncoderValue label="URL" value={server.url} secret />
      ) : (
        server.fields.map(field => (
          <EncoderValue key={field.name} label={field.label} value={field.value} secret={field.secret} />
        ))
      )}
    </ItemContent>
  </Item>
);

interface EncoderValueProps {
  label: string;
  value: string;
  /** Hidden until shown, as a stream key is. */
  secret?: boolean;
}

/** One value to paste into an encoder, with a button that copies it; a secret one hidden until shown. */
const EncoderValue: FC<EncoderValueProps> = ({ label, value, secret = false }) => {
  const [shown, setShown] = useState(!secret);
  return (
    <ItemDescription className="flex min-w-0 items-center gap-2 text-custom-12">
      <span className="shrink-0 text-muted-foreground">{label}</span>
      <code className="min-w-0 flex-1 truncate font-mono text-foreground">{shown ? value : '••••••••••••'}</code>
      {secret && (
        <Button variant="ghost" size="xs" onClick={() => setShown(!shown)}>
          {shown ? 'Hide' : 'Show'}
        </Button>
      )}
      <CopyButton value={value} label={`Copy ${label.toLowerCase()}`} />
    </ItemDescription>
  );
};

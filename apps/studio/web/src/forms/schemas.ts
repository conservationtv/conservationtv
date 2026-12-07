import { chatName, MAX_ALIAS_LENGTH, MAX_ALIASES } from '@conservationtv/cameras';
import { STANDARD_WORDS } from '@conservationtv/chat';
import { z } from 'zod';

// Form inputs, validated in the browser before anything is sent. Limits mirror the studio API's own validation.

export const EmailSchema = z.object({
  email: z.email('Enter an email address.')
});
export type Email = z.output<typeof EmailSchema>;
export type EmailInput = z.input<typeof EmailSchema>;

export const CodeSchema = z.object({
  otp: z
    .string()
    .trim()
    .regex(/^\d{6}$/, 'Enter the 6-digit code from your email.')
});
export type Code = z.output<typeof CodeSchema>;
export type CodeInput = z.input<typeof CodeSchema>;

export const AccountNameSchema = z.object({
  name: z.string().trim().min(1, 'Enter a name.').max(120, 'Use 120 characters or fewer.')
});
export type AccountName = z.output<typeof AccountNameSchema>;
export type AccountNameInput = z.input<typeof AccountNameSchema>;

export const PasskeyNameSchema = z.object({
  name: z.string().trim().max(64, 'Use 64 characters or fewer.')
});
export type PasskeyName = z.output<typeof PasskeyNameSchema>;
export type PasskeyNameInput = z.input<typeof PasskeyNameSchema>;

export const DeviceCodeSchema = z.object({
  userCode: z
    .string()
    .trim()
    .min(1, 'Enter the code the device shows.')
    .transform(code => code.toUpperCase().replace(/[\s-]/g, ''))
});
export type DeviceCode = z.output<typeof DeviceCodeSchema>;
export type DeviceCodeInput = z.input<typeof DeviceCodeSchema>;

export const RtmpChannelSchema = z.object({
  name: z.string().trim().min(1, 'Enter a name.').max(120, 'Use 120 characters or fewer.'),
  url: z
    .string()
    .trim()
    .regex(/^rtmps?:\/\/[^\s/]+\/\S+$/u, 'Enter an rtmp:// or rtmps:// server URL, with its application.'),
  key: z.string().trim().min(1, 'Enter the stream key.').max(512, 'Use 512 characters or fewer.')
});
export type RtmpChannel = z.output<typeof RtmpChannelSchema>;
export type RtmpChannelInput = z.input<typeof RtmpChannelSchema>;

/** A name for anything an organisation names: a network, an agent, a camera, a gateway, a stream. */
export const NameSchema = z.object({
  name: z.string().trim().min(1, 'Enter a name.').max(120, 'Use 120 characters or fewer.')
});
export type Name = z.output<typeof NameSchema>;
export type NameInput = z.input<typeof NameSchema>;

/** The choice that has an output driven from outside the studio, among the shows it can follow. */
export const EXTERNAL_DRIVER = 'external';

/**
 * A new output: its name, and what drives its scenes, as one choice: a show's ID, empty for no show yet, or
 * `EXTERNAL_DRIVER` for something outside the studio. Becomes the API's `control` and `showId`.
 */
export const NewOutputSchema = z
  .object({
    name: z.string().trim().min(1, 'Enter a name.').max(120, 'Use 120 characters or fewer.'),
    driver: z.string()
  })
  .transform(({ name, driver }) =>
    driver === EXTERNAL_DRIVER
      ? { name, control: 'external' as const, showId: null }
      : { name, control: 'show' as const, showId: driver || null }
  );
export type NewOutput = z.output<typeof NewOutputSchema>;
export type NewOutputInput = z.input<typeof NewOutputSchema>;

/** An agent: its name, the network it is on, and its priority among that network's agents, typed as text. */
export const NewAgentSchema = z.object({
  name: z.string().trim().min(1, 'Enter a name.').max(120, 'Use 120 characters or fewer.'),
  networkId: z.uuid('Choose a network.'),
  priority: z
    .string()
    .trim()
    .regex(/^-?\d+$/, 'Enter a whole number.')
    .transform(Number)
    .pipe(z.number().min(-1000, 'Use -1000 or more.').max(1000, 'Use 1000 or fewer.'))
});
export type NewAgent = z.output<typeof NewAgentSchema>;
export type NewAgentInput = z.input<typeof NewAgentSchema>;

/** The name an account goes by in one organisation, as its members see it. */
export const DisplayNameSchema = z.object({
  displayName: z.string().trim().min(1, 'Enter a name.').max(120, 'Use 120 characters or fewer.')
});
export type DisplayName = z.output<typeof DisplayNameSchema>;
export type DisplayNameInput = z.input<typeof DisplayNameSchema>;

/** A new organisation: its name, and the name its creator goes by there. */
export const NewOrganisationSchema = z.object({
  name: z.string().trim().min(1, 'Enter a name.').max(120, 'Use 120 characters or fewer.'),
  displayName: z.string().trim().min(1, 'Enter a name.').max(120, 'Use 120 characters or fewer.')
});
export type NewOrganisation = z.output<typeof NewOrganisationSchema>;
export type NewOrganisationInput = z.input<typeof NewOrganisationSchema>;

/** Who an invitation is sent to: an email address, which is sent its link. */
export const InvitationEmailSchema = z.object({
  email: z.email('Enter an email address.').max(320, 'Use 320 characters or fewer.')
});
export type InvitationEmail = z.output<typeof InvitationEmailSchema>;
export type InvitationEmailInput = z.input<typeof InvitationEmailSchema>;

/** What an agent's own page edits: its device's name, and its priority. Its network never changes. */
export const AgentSettingsSchema = NewAgentSchema.pick({ name: true, priority: true });
export type AgentSettings = z.output<typeof AgentSettingsSchema>;
export type AgentSettingsInput = z.input<typeof AgentSettingsSchema>;

/** A network chosen from a select: the empty choice is the internet, which the API names `null`. */
const NetworkChoiceSchema = z.string().transform(networkId => networkId || null);
export type NetworkChoice = z.output<typeof NetworkChoiceSchema>;

/** A device's name and network, as administrators change them whatever its kind. */
export const DeviceDetailsSchema = z.object({
  name: z.string().trim().min(1, 'Enter a name.').max(120, 'Use 120 characters or fewer.'),
  networkId: NetworkChoiceSchema
});
export type DeviceDetails = z.output<typeof DeviceDetailsSchema>;
export type DeviceDetailsInput = z.input<typeof DeviceDetailsSchema>;

/** The resolutions an Axis camera streams, as VAPIX lists them, typed as one list: "1280x720, 640x360". */
const CameraResolutionsSchema = z
  .string()
  .trim()
  .regex(/^\d{2,5}x\d{2,5}(?:[\s,]+\d{2,5}x\d{2,5})*$/u, 'List the resolutions it streams, such as 1280x720, 640x360.')
  .transform(list => list.split(/[\s,]+/u));
export type CameraResolutions = z.output<typeof CameraResolutionsSchema>;

/** An Axis camera's RTSP port, typed as text: empty for its default, 554. */
const CameraRtspPortSchema = z
  .string()
  .trim()
  .regex(/^\d{0,5}$/u, 'Enter a port number, or leave it empty for 554.')
  .transform(port => (port === '' ? undefined : Number(port)))
  .pipe(z.int().min(1, 'Use a port from 1 to 65535.').max(65_535, 'Use a port from 1 to 65535.').optional());
export type CameraRtspPort = z.output<typeof CameraRtspPortSchema>;

// A camera's settings are a choice of driver, each reading its own fields. The form keeps every driver's fields as
// typed, so switching back and forth keeps them; the chosen driver then checks only its own and ignores the rest.

/** Every driver's fields, as the form holds them. */
const CameraFormFieldsSchema = z.object({
  driver: z.enum(['axis', 'rtsp']),
  host: z.string(),
  rtspPort: z.string(),
  resolutions: z.string(),
  url: z.string()
});
export type CameraFormFields = z.output<typeof CameraFormFieldsSchema>;

/** An Axis camera: its web server's address, its RTSP port, and the resolutions it streams. */
const AxisCameraFieldsSchema = z.object({
  driver: z.literal('axis'),
  host: z
    .string()
    .trim()
    .pipe(z.url({ protocol: /^https?$/u, error: 'Enter its web address, such as http://192.168.1.10.' })),
  rtspPort: CameraRtspPortSchema,
  resolutions: CameraResolutionsSchema,
  url: z.string()
});
type AxisCameraFields = z.output<typeof AxisCameraFieldsSchema>;

/** Any camera with one RTSP stream: its URL, without the credentials, which are kept apart and never shown. */
const RtspCameraFieldsSchema = z.object({
  driver: z.literal('rtsp'),
  host: z.string(),
  rtspPort: z.string(),
  resolutions: z.string(),
  url: z
    .string()
    .trim()
    .pipe(z.url({ error: 'Enter its stream’s URL, such as rtsp://192.168.1.10:554/stream.' }))
    .refine(
      url => !/^[a-z][a-z\d+.-]*:\/\/[^/]*@/iu.test(url),
      'Leave the username and password out: they’re kept apart, as its credentials.'
    )
});
type RtspCameraFields = z.output<typeof RtspCameraFieldsSchema>;

/** The settings the API keeps for a camera, from its driver's fields. */
function cameraSettingsOf(fields: AxisCameraFields | RtspCameraFields) {
  if (fields.driver === 'rtsp') return { driver: fields.driver, url: fields.url };
  return { driver: fields.driver, host: fields.host, rtspPort: fields.rtspPort, resolutions: fields.resolutions };
}

/** How a camera is reached, as its settings page edits them: replaced whole. */
export const CameraSettingsSchema = CameraFormFieldsSchema.pipe(
  z.discriminatedUnion('driver', [AxisCameraFieldsSchema, RtspCameraFieldsSchema])
).transform(cameraSettingsOf);
export type CameraSettings = z.output<typeof CameraSettingsSchema>;
export type CameraSettingsInput = z.input<typeof CameraSettingsSchema>;

/** A camera's username and password. Write-only: they replace what is kept, which is never read back. */
export const CameraCredentialsSchema = z.object({
  username: z.string().trim().min(1, 'Enter the username.').max(120, 'Use 120 characters or fewer.'),
  password: z.string().max(256, 'Use 256 characters or fewer.')
});
export type CameraCredentials = z.output<typeof CameraCredentialsSchema>;
export type CameraCredentialsInput = z.input<typeof CameraCredentialsSchema>;

/** What a camera is also called in chat, typed as one list: "pond, hide cam". Empty for no other names. */
const CameraAliasListSchema = z
  .string()
  .transform(list =>
    list
      .split(/[,\n]+/u)
      .map(alias => alias.trim())
      .filter(alias => alias !== '')
  )
  .pipe(
    z
      .array(
        z
          .string()
          .max(MAX_ALIAS_LENGTH, `Use ${MAX_ALIAS_LENGTH} characters or fewer for each.`)
          .refine(alias => chatName(alias) !== '', 'Each needs a letter or a digit: chat ignores everything else.')
      )
      .max(MAX_ALIASES, `Use ${MAX_ALIASES} or fewer.`)
      .refine(
        aliases => new Set(aliases.map(chatName)).size === aliases.length,
        'Two of these are the same to chat, which ignores case, spaces and punctuation.'
      )
  );
export type CameraAliasList = z.output<typeof CameraAliasListSchema>;

/** A camera's aliases, as its page edits them: replaced whole. */
export const CameraAliasesSchema = z.object({ aliases: CameraAliasListSchema });
export type CameraAliases = z.output<typeof CameraAliasesSchema>;
export type CameraAliasesInput = z.input<typeof CameraAliasesSchema>;

/** What a saved position of a camera is called, such as "home": what chat names it by. */
export const PresetNameSchema = z.object({
  name: z.string().trim().min(1, 'Enter a name.').max(60, 'Use 60 characters or fewer.')
});
export type PresetName = z.output<typeof PresetNameSchema>;
export type PresetNameInput = z.input<typeof PresetNameSchema>;

/** Whether a camera feeds its streams: only an enabled one does. */
const CameraStateSchema = z.enum(['enabled', 'locked', 'disabled']);
export type CameraState = z.output<typeof CameraStateSchema>;

/** What a new camera has beside its driver's fields: its name, network, optional credentials and state. */
const NEW_CAMERA_DETAILS = {
  name: z.string().trim().min(1, 'Enter a name.').max(120, 'Use 120 characters or fewer.'),
  networkId: NetworkChoiceSchema,
  username: z.string().trim().max(120, 'Use 120 characters or fewer.'),
  password: z.string().max(256, 'Use 256 characters or fewer.'),
  state: CameraStateSchema
};

/** A new camera's fields, as the form holds them. */
const NewCameraFormFieldsSchema = CameraFormFieldsSchema.extend({
  name: z.string(),
  networkId: z.string(),
  username: z.string(),
  password: z.string(),
  state: CameraStateSchema
});
export type NewCameraFormFields = z.output<typeof NewCameraFormFieldsSchema>;

/** The credentials a new camera is made with: none when no username is given. */
function newCameraCredentialsOf(username: string, password: string) {
  return username === '' ? undefined : { username, password };
}

/** A new camera, as the API takes it: the driver's fields become its settings, a username and password its credentials. */
export const NewCameraSchema = NewCameraFormFieldsSchema.pipe(
  z.discriminatedUnion('driver', [
    AxisCameraFieldsSchema.extend(NEW_CAMERA_DETAILS),
    RtspCameraFieldsSchema.extend(NEW_CAMERA_DETAILS)
  ])
)
  .refine(camera => camera.username !== '' || camera.password === '', {
    path: ['username'],
    error: 'Enter the username that goes with the password.'
  })
  .transform(camera => ({
    name: camera.name,
    networkId: camera.networkId,
    settings: cameraSettingsOf(camera),
    credentials: newCameraCredentialsOf(camera.username, camera.password),
    state: camera.state
  }));
export type NewCamera = z.output<typeof NewCameraSchema>;
export type NewCameraInput = z.input<typeof NewCameraSchema>;

/** A URL in place of the one a MediaMTX gateway's agent registers for a protocol, with that protocol's schemes. */
function gatewayUrlOverride(schemes: readonly string[], example: string) {
  return z
    .string()
    .trim()
    .refine(
      url => url === '' || (URL.canParse(url) && schemes.includes(new URL(url).protocol)),
      `Enter a URL such as ${example}, or leave it empty.`
    );
}

/** A MediaMTX gateway's URL overrides by protocol, each empty to use what its agent registers. */
const GatewayUrlsSchema = z.object({
  webrtc: gatewayUrlOverride(['http:', 'https:'], 'https://hide.example.org:8889'),
  rtsp: gatewayUrlOverride(['rtsp:'], 'rtsp://hide.example.org:8554'),
  rtsps: gatewayUrlOverride(['rtsps:'], 'rtsps://hide.example.org:8322'),
  rtmp: gatewayUrlOverride(['rtmp:'], 'rtmp://hide.example.org:1935'),
  rtmps: gatewayUrlOverride(['rtmps:'], 'rtmps://hide.example.org:1936'),
  hls: gatewayUrlOverride(['http:', 'https:'], 'https://hide.example.org:8888')
});
export type GatewayUrls = z.output<typeof GatewayUrlsSchema>;

/** A MediaMTX gateway: its name, its network, and the URL overrides its settings keep, only those given. */
export const GatewaySchema = z
  .object({
    name: z.string().trim().min(1, 'Enter a name.').max(120, 'Use 120 characters or fewer.'),
    networkId: NetworkChoiceSchema,
    urls: GatewayUrlsSchema
  })
  .transform(({ name, networkId, urls }) => ({
    name,
    networkId,
    settings: { urls: Object.fromEntries(Object.entries(urls).filter(([, url]) => url !== '')) }
  }));
export type Gateway = z.output<typeof GatewaySchema>;
export type GatewayInput = z.input<typeof GatewaySchema>;

/** A relay's address for one protocol, as its dashboard gives it: with one of the schemes given, or empty for none. */
function relayUrl(schemes: readonly string[], example: string, required = false) {
  return z
    .string()
    .trim()
    .refine(
      url => (url === '' && !required) || (URL.canParse(url) && schemes.includes(new URL(url).protocol)),
      required ? `Enter a URL such as ${example}.` : `Enter a URL such as ${example}, or leave it empty.`
    );
}

/** Whether any of a relay's fields for one pair is filled in: then the pair is given, and all of it is asked for. */
const anyOf = (...values: string[]) => values.some(value => value !== '');

/** A relay's form's fields, as typed, for the checks of each pair. */
interface RelayFieldsInput {
  protocol: 'srt' | 'rtmp';
  srtla: string;
  srt: string;
  srtRead: string;
  rtmpServer: string;
  rtmpStreamKey: string;
  rtmpRead: string;
}

/** What is missing from a pair, by the field it is asked at. */
type Missing = [field: keyof RelayFieldsInput, message: string][];

/** What SRT's pair lacks, when it is given (any of it is filled in) or is the one the relay is used by. */
function srtMissing(relay: RelayFieldsInput): Missing {
  if (!anyOf(relay.srtla, relay.srt, relay.srtRead) && relay.protocol !== 'srt') return [];
  const missing: Missing = [];
  if (!anyOf(relay.srtla, relay.srt)) missing.push(['srt', 'Enter where SRTLA or SRT publishes, or both.']);
  if (relay.srtRead === '') missing.push(['srtRead', 'Enter the SRT playback URL.']);
  return missing;
}

/** What RTMP's pair lacks, when it is given (any of it is filled in) or is the one the relay is used by. */
function rtmpMissing(relay: RelayFieldsInput): Missing {
  if (!anyOf(relay.rtmpServer, relay.rtmpStreamKey, relay.rtmpRead) && relay.protocol !== 'rtmp') return [];
  const fields: Missing = [
    ['rtmpServer', 'Enter the RTMP server.'],
    ['rtmpStreamKey', 'Enter the RTMP stream key.'],
    ['rtmpRead', 'Enter the RTMP playback URL.']
  ];
  return fields.filter(([field]) => relay[field] === '');
}

/**
 * An IRLrelays relay: its name, the pair of its addresses it is used by (`protocol`), and everything its dashboard gives,
 * which are its credentials: a pair of addresses by protocol, as a relay is read by the protocol it is published by.
 * SRT's is where SRTLA, SRT or both publish (at least one) and its SRT playback URL; RTMP's is its server and stream key
 * and its RTMP playback URL. At least the pair it is used by is given, whole. Then the private stats URL NOALBS reads.
 */
export const RelayGatewaySchema = z
  .object({
    name: z.string().trim().min(1, 'Enter a name.').max(120, 'Use 120 characters or fewer.'),
    protocol: z.enum(['srt', 'rtmp']),
    srtla: relayUrl(['srtla:'], 'srtla://relay.example.com:4002?streamid=…'),
    srt: relayUrl(['srt:'], 'srt://relay.example.com:4001?streamid=…'),
    srtRead: relayUrl(['srt:'], 'srt://relay.example.com:4000?streamid=…'),
    rtmpServer: relayUrl(['rtmp:', 'rtmps:'], 'rtmp://relay.example.com/live'),
    rtmpStreamKey: z.string().trim(),
    rtmpRead: relayUrl(['rtmp:'], 'rtmp://relay.example.com/play/…'),
    stats: relayUrl(['https:'], 'https://relay.example.com/stats/…')
  })
  .superRefine((relay, context) => {
    for (const [field, message] of [...srtMissing(relay), ...rtmpMissing(relay)]) {
      context.addIssue({ code: 'custom', message, path: [field] });
    }
  })
  .transform(relay => ({
    name: relay.name,
    settings: { protocol: relay.protocol },
    credentials: {
      // Only the pairs given, and of SRT's only the addresses given: the API refuses an empty one.
      ...(relay.srtRead !== '' && {
        srt: {
          publish: {
            ...(relay.srtla !== '' && { srtla: relay.srtla }),
            ...(relay.srt !== '' && { srt: relay.srt })
          },
          read: relay.srtRead
        }
      }),
      ...(relay.rtmpRead !== '' && {
        rtmp: { publish: { server: relay.rtmpServer, streamKey: relay.rtmpStreamKey }, read: relay.rtmpRead }
      }),
      ...(relay.stats !== '' && { stats: relay.stats })
    }
  }));
export type RelayGateway = z.output<typeof RelayGatewaySchema>;
export type RelayGatewayInput = z.input<typeof RelayGatewaySchema>;

/** A Cloudflare relay's connection token: a signed token in three parts, pasted whole. */
function relayToken() {
  return z
    .string()
    .trim()
    .refine(token => token.split('.').length === 3, 'Paste the whole token from the relay’s page in Cloudflare.');
}

/**
 * A Cloudflare MoQ relay: its name, and its two connection tokens, which are its credentials: the one that publishes
 * and subscribes, and the one that only subscribes.
 */
export const CloudflareMoqGatewaySchema = z
  .object({
    name: z.string().trim().min(1, 'Enter a name.').max(120, 'Use 120 characters or fewer.'),
    publish: relayToken(),
    subscribe: relayToken()
  })
  .refine(relay => relay.publish !== relay.subscribe, {
    message: 'Enter the relay’s subscribe-only token here, not the same token again.',
    path: ['subscribe']
  })
  .transform(relay => ({ name: relay.name, credentials: { publish: relay.publish, subscribe: relay.subscribe } }));
export type CloudflareMoqGateway = z.output<typeof CloudflareMoqGatewaySchema>;
export type CloudflareMoqGatewayInput = z.input<typeof CloudflareMoqGatewaySchema>;

/**
 * What can change about a delivery once it is made: what feeds it (another of the stream's exposures, or the empty
 * string for its source), and the device pinned to publish it (the empty string to let the system choose).
 */
export const ExposureFeedSchema = z.object({
  upstreamExposureId: z.string().transform(id => id || null),
  publisherDeviceId: z.string().transform(id => id || null)
});
export type ExposureFeed = z.output<typeof ExposureFeedSchema>;
export type ExposureFeedInput = z.input<typeof ExposureFeedSchema>;

/** Delivering a stream to a gateway, which the delivery stays at, with what feeds it and who publishes it. */
export const ExposureSchema = ExposureFeedSchema.extend({ gatewayId: z.string().min(1, 'Choose a gateway.') });
export type Exposure = z.output<typeof ExposureSchema>;
export type ExposureInput = z.input<typeof ExposureSchema>;

/** What can change about a recorder once it is made: which of its stream's exposures it records. */
export const RecorderDeliverySchema = z.object({ exposureId: z.string().min(1, 'Choose a delivery to record.') });
export type RecorderDelivery = z.output<typeof RecorderDeliverySchema>;
export type RecorderDeliveryInput = z.input<typeof RecorderDeliverySchema>;

/** Recording one of a stream's exposures, the largest picture it carries, by a kind of recorder, which it stays. */
export const RecorderSchema = RecorderDeliverySchema.extend({
  kind: z.string().trim().min(1, 'Enter the kind of recorder.').max(60, 'Use 60 characters or fewer.')
});
export type Recorder = z.output<typeof RecorderSchema>;
export type RecorderInput = z.input<typeof RecorderSchema>;

/** Where a new stream comes from: a camera, or whatever publishes to it. */
export const StreamSourceSchema = z.enum(['camera', 'publisher']);
export type StreamSource = z.output<typeof StreamSourceSchema>;

/**
 * A stream's short code, as typed: one to four letters and digits, kept in capitals, what chat and a show's controls
 * call it by. Empty for none, which the API takes as null.
 */
export const StreamCodeSchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9]{0,4}$/u, 'Use up to four letters and digits.')
  .transform(code => code || null);
export type StreamCode = z.output<typeof StreamCodeSchema>;

/** A stream's name and short code, as the form that renames it holds them. */
export const StreamNameSchema = NameSchema.extend({ code: StreamCodeSchema });
export type StreamName = z.output<typeof StreamNameSchema>;
export type StreamNameInput = z.input<typeof StreamNameSchema>;

/**
 * A new stream: its name and short code; its source, a camera or whatever publishes it (with the device pinned to, or
 * the empty string for none yet); and the gateways it is delivered to from the start.
 */
export const NewStreamSchema = NameSchema.extend({
  code: StreamCodeSchema,
  source: StreamSourceSchema,
  cameraId: z.string(),
  publisherDeviceId: z.string().transform(id => id || null),
  deliveries: z.array(z.object({ gatewayId: z.string() }))
}).refine(stream => stream.source !== 'camera' || stream.cameraId !== '', {
  message: 'Choose a camera.',
  path: ['cameraId']
});
export type NewStream = z.output<typeof NewStreamSchema>;
export type NewStreamInput = z.input<typeof NewStreamSchema>;

/** A resolution chosen as `<width>x<height>`, both even, within what a show's programme may be. */
const ResolutionSchema = z
  .string()
  .regex(/^\d{2,4}x\d{2,4}$/u, 'Choose a resolution.')
  .transform(resolution => {
    const [width = 0, height = 0] = resolution.split('x').map(Number);
    return { width, height };
  })
  .pipe(
    z.object({
      width: z.int().min(160).max(3840).multipleOf(2, 'Use an even width.'),
      height: z.int().min(90).max(2160).multipleOf(2, 'Use an even height.')
    })
  );
export type Resolution = z.output<typeof ResolutionSchema>;

/**
 * How a show's programme is encoded, chosen as text: its resolution, frame rate, constant bitrate in kbps and keyframe
 * interval in seconds, within the API's limits.
 */
export const EncodingSchema = z
  .object({
    resolution: ResolutionSchema,
    fps: z
      .string()
      .regex(/^\d+$/u, 'Choose a frame rate.')
      .transform(Number)
      .pipe(z.int().min(1, 'Use 1 to 60 frames a second.').max(60, 'Use 1 to 60 frames a second.')),
    bitrateKbps: z
      .string()
      .trim()
      .regex(/^\d+$/u, 'Enter a whole number of kbps.')
      .transform(Number)
      .pipe(z.int().min(500, 'Use 500 kbps or more.').max(50_000, 'Use 50000 kbps or fewer.')),
    keyframeSeconds: z
      .string()
      .regex(/^\d+$/u, 'Choose a keyframe interval.')
      .transform(Number)
      .pipe(z.int().min(1, 'Use 1 to 10 seconds.').max(10, 'Use 1 to 10 seconds.'))
  })
  .transform(({ resolution, ...rest }) => ({ ...resolution, ...rest }));
export type Encoding = z.output<typeof EncodingSchema>;
export type EncodingInput = z.input<typeof EncodingSchema>;

/**
 * Where an output reads every stream from, chosen from a select: one gateway's ID, or the empty string for each
 * stream's read to choose, which the API names `null`.
 */
export const InputGatewaySchema = z.object({ inputGatewayId: z.string().transform(id => id || null) });
export type InputGateway = z.output<typeof InputGatewaySchema>;
export type InputGatewayInput = z.input<typeof InputGatewaySchema>;

/** Who may use a chat command: everyone, or only those who are at least this in the channel. */
const ChatAudienceSchema = z.enum(['everyone', 'subscriber', 'vip', 'moderator', 'broadcaster']);
export type ChatAudience = z.output<typeof ChatAudienceSchema>;

/** How long a chat command rests after it runs, typed in seconds. */
const ChatCooldownSchema = z
  .string()
  .trim()
  .regex(/^\d+$/u, 'Enter a whole number of seconds.')
  .transform(Number)
  .pipe(z.int().max(86_400, 'Use a day (86400 seconds) or less.'));
export type ChatCooldown = z.output<typeof ChatCooldownSchema>;

/**
 * One of the organisation's own chat commands, as the API takes it: the word it is used by, who may use it, how long
 * it rests, and what it says. Its word can't be one a standard command is used by, by its name or an alias.
 */
export const ChatCommandSettingsSchema = z
  .object({
    name: z
      .string()
      .trim()
      // Typed with its `!` or in capitals, it is still the same word.
      .transform(name => name.replace(/^!/u, '').toLowerCase())
      .pipe(
        z
          .string()
          .regex(
            /^[a-z0-9][a-z0-9_-]{0,39}$/u,
            'Use up to 40 lowercase letters, digits, - and _, starting with a letter or digit.'
          )
          .refine(name => !STANDARD_WORDS.has(name), 'A standard command is already used by that word.')
      ),
    audience: ChatAudienceSchema,
    cooldownSeconds: ChatCooldownSchema,
    text: z.string().trim().min(1, 'Enter what it says.').max(400, 'Use 400 characters or fewer.')
  })
  .transform(command => ({
    name: command.name,
    audience: command.audience,
    cooldownSeconds: command.cooldownSeconds,
    action: { kind: 'reply' as const, text: command.text }
  }));
export type ChatCommandSettings = z.output<typeof ChatCommandSettingsSchema>;
export type ChatCommandSettingsInput = z.input<typeof ChatCommandSettingsSchema>;

/** What the organisation changes about a standard command: who may use it and how long it rests. */
export const StandardChatCommandSettingsSchema = z.object({
  audience: ChatAudienceSchema,
  cooldownSeconds: ChatCooldownSchema
});
export type StandardChatCommandSettings = z.output<typeof StandardChatCommandSettingsSchema>;
export type StandardChatCommandSettingsInput = z.input<typeof StandardChatCommandSettingsSchema>;

/** The kinds of place an organisation's alerts can go. */
export const ALERT_DESTINATION_KINDS = ['webhook', 'discord', 'email'] as const;

/** How many addresses an email destination may send to, as the API allows. */
const MAX_ALERT_RECIPIENTS = 10;

/** A Discord channel's webhook URL, as Discord copies it. */
const DISCORD_WEBHOOK_URL = /^https:\/\/(?:(?:canary|ptb)\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+$/u;

/** Email addresses typed in one field, separated by commas, semicolons or spaces. */
function recipientsOf(text: string): string[] {
  return text.split(/[\s,;]+/u).filter(address => address.length > 0);
}

/** A field's problem, by the field. */
interface FieldProblem {
  path: [string];
  message: string;
}

/** What is wrong with where a destination reaches, if anything, by its kind: a URL for a webhook or Discord, else addresses. */
function targetProblemOf(
  kind: (typeof ALERT_DESTINATION_KINDS)[number],
  url: string,
  recipientsText: string
): FieldProblem | undefined {
  if (kind === 'webhook')
    return /^https:\/\/[^\s/]+\.[^\s/]+(?:\/\S*)?$/u.test(url)
      ? undefined
      : { path: ['url'], message: 'Enter an https:// URL on a public domain name.' };
  if (kind === 'discord')
    return DISCORD_WEBHOOK_URL.test(url)
      ? undefined
      : { path: ['url'], message: 'Enter the channel’s webhook URL: https://discord.com/api/webhooks/…' };
  return recipientsProblemOf(recipientsOf(recipientsText));
}

/** What is wrong with an email destination's addresses, if anything: none, too many, or one that isn't one. */
function recipientsProblemOf(recipients: readonly string[]): FieldProblem | undefined {
  if (recipients.length === 0) return { path: ['recipients'], message: 'Enter an email address.' };
  if (recipients.length > MAX_ALERT_RECIPIENTS)
    return { path: ['recipients'], message: `Use ${MAX_ALERT_RECIPIENTS} addresses or fewer.` };
  if (recipients.some(address => !z.email().safeParse(address).success))
    return { path: ['recipients'], message: 'Check each is an email address.' };
  return undefined;
}

/**
 * An alert destination: its name; where it reaches, by its kind (a webhook's or Discord channel's URL, or email
 * addresses); and every network, or only some. Sent as the API takes it: the target by its kind, and `networkIds`
 * null for every network.
 */
export const AlertDestinationSettingsSchema = z
  .object({
    name: z.string().trim().min(1, 'Enter a name.').max(120, 'Use 120 characters or fewer.'),
    kind: z.enum(ALERT_DESTINATION_KINDS),
    url: z.string().trim(),
    recipients: z.string(),
    everyNetwork: z.boolean(),
    networkIds: z.array(z.string())
  })
  .superRefine((value, context) => {
    const problem = targetProblemOf(value.kind, value.url, value.recipients);
    if (problem !== undefined) context.addIssue({ code: 'custom', ...problem });
    if (!value.everyNetwork && value.networkIds.length === 0)
      context.addIssue({
        code: 'custom',
        path: ['networkIds'],
        message: 'Choose at least one network, or every network.'
      });
  })
  .transform(value => ({
    name: value.name,
    networkIds: value.everyNetwork ? null : value.networkIds,
    target:
      value.kind === 'email'
        ? { kind: 'email' as const, recipients: recipientsOf(value.recipients) }
        : { kind: value.kind, url: value.url }
  }));
export type AlertDestinationSettings = z.output<typeof AlertDestinationSettingsSchema>;
export type AlertDestinationSettingsInput = z.input<typeof AlertDestinationSettingsSchema>;

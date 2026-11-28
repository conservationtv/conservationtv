import { z } from 'zod';
import {
  EndpointIdSchema,
  fitsStatsPrefix,
  GrantSubjectSchema,
  MoqRelativePathSchema,
  MoqRootSchema
} from './identifiers.ts';

const MAX_PATHS_PER_ACTION = 32;
/** The longest credential any relay protocol here is issued for, before the environment's ceiling. */
export const PROTOCOL_MAX_LIFETIME_SECONDS = 86_400;

const uniquePaths = (paths: string[]) => new Set(paths).size === paths.length;

const MoqPathListSchema = z
  .array(MoqRelativePathSchema)
  .max(MAX_PATHS_PER_ACTION)
  .refine(uniquePaths, 'Duplicate path');
export type MoqPathList = z.output<typeof MoqPathListSchema>;

const moqRequestMembers = {
  /** Relative to the consumer's namespace, which gatekeeper prefixes. */
  root: MoqRootSchema,
  publish: MoqPathListSchema,
  subscribe: MoqPathListSchema,
  /**
   * Read the relays' traffic stats for `root` instead of its broadcasts: the token is rooted at the stats the relays
   * publish for it, `.stats/<namespace>/<root>`, which only ever covers the consumer's own traffic. Read-only.
   */
  stats: z.boolean().default(false)
};

type MoqCapabilityMembers = z.output<z.ZodObject<typeof moqRequestMembers>>;

const moqRules = <Schema extends z.ZodType<MoqCapabilityMembers>>(schema: Schema) =>
  schema
    .refine(moq => moq.publish.length + moq.subscribe.length > 0, 'A MoQ capability must publish or subscribe')
    .refine(moq => !moq.stats || moq.publish.length === 0, 'Stats are read-only: a stats capability cannot publish')
    .refine(moq => !moq.stats || fitsStatsPrefix(moq.root), 'A stats root must leave room for the stats prefix');

/** Version 1's MoQ capability, frozen in v1.0.0. */
const MoqRequestV1Schema = moqRules(z.strictObject(moqRequestMembers));

/** What the consumer expects a capability's sessions to carry, which weighs them against a relay's budget. */
export const MoqKindSchema = z
  .enum(['publisher', 'viewer', 'monitor'])
  .describe(
    '`publisher` sends media, `viewer` receives it, and `monitor` only checks briefly (what is announced). By default, a capability that may publish is a publisher and any other a viewer. Stats capabilities are always weighed as stats.'
  );

export type MoqKind = z.output<typeof MoqKindSchema>;

const MoqRequestSchema = moqRules(z.strictObject({ ...moqRequestMembers, kind: MoqKindSchema.optional() }));
export type MoqRequest = z.output<typeof MoqRequestSchema>;

const IrohRequestSchema = z.strictObject({
  endpoint_id: EndpointIdSchema,
  action: z.literal('connect')
});
export type IrohRequest = z.output<typeof IrohRequestSchema>;

const capabilitiesOf = <Moq extends z.ZodType<MoqRequest>>(moq: Moq) =>
  z
    .strictObject({
      moq: moq.optional(),
      iroh: IrohRequestSchema.optional()
    })
    .refine(capabilities => capabilities.moq || capabilities.iroh, 'At least one capability is required');

const grantMembers = {
  subject: GrantSubjectSchema.describe('Who the credentials are for, recorded for audit, such as `app:device:42`.'),
  expires_in: z.int().min(1).max(PROTOCOL_MAX_LIFETIME_SECONDS)
};

/** The grant a consumer asks for, in version 1. Every level is strict: an unknown member could change its meaning. */
export const GrantV1Schema = z.strictObject({
  ...grantMembers,
  requested_capabilities: capabilitiesOf(MoqRequestV1Schema)
});
export type GrantV1 = z.output<typeof GrantV1Schema>;

/** Where the credentials' holder is, so their relay can be the nearest with room. */
export const LocationSchema = z
  .strictObject({ latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180) })
  .describe("The holder's approximate position, in degrees, such as the Cloudflare edge's for their request.");
export type Location = z.output<typeof LocationSchema>;

/** The grant a consumer asks for from version 2: with what its MoQ sessions carry, and where their holder is. */
export const GrantSchema = z.strictObject({
  ...grantMembers,
  requested_capabilities: capabilitiesOf(MoqRequestSchema),
  location: LocationSchema.optional()
});
export type Grant = z.output<typeof GrantSchema>;
export type RequestedCapabilities = Grant['requested_capabilities'];

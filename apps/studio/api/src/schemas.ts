// Only shared response components live here. Each route declares its input schema inline. Named schemas
// (`meta({ id })`) name the same types wherever they appear in a response.
export { ApiErrorSchema, type ApiError } from '@conservationtv/versioned-api/server';
export { RelaySchema, type Relay } from './topology/iroh.ts';
export {
  DeliveryPublisherSchema,
  ExposurePublisherSchema,
  MediamtxAuthSchema,
  MediamtxTlsSchema,
  PlannedPublisherSchema,
  PreviewConnectSchema,
  PreviewPublishConnectSchema,
  PublishConnectSchema,
  PublishedRenditionSchema,
  PublisherConnectSchema,
  RelayPageSchema,
  StatsConnectSchema,
  WatchConnectSchema,
  WatchedExposureSchema,
  type DeliveryPublisher,
  type ExposurePublisher,
  type MediamtxAuth,
  type MediamtxTls,
  type PlannedPublisher,
  type PreviewConnect,
  type PreviewPublishConnect,
  type PublishConnect,
  type PublishedRendition,
  type PublisherConnect,
  type RelayPage,
  type StatsConnect,
  type WatchConnect,
  type WatchedExposure
} from './configuration/plan/types.ts';
export { RenditionSchema, type Rendition } from './topology/renditions.ts';

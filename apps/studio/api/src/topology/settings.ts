import { z } from 'zod';

export const SettingsSchema = z
  .record(z.string().max(120), z.json())
  .describe('Settings validated by the implementation that reads them.');
export type Settings = z.output<typeof SettingsSchema>;

/** A managed network, or `null` for the public internet. */
export const NetworkReferenceSchema = z
  .uuid()
  .nullable()
  .describe('A network of the organisation, or null for the internet.');
export type NetworkReference = z.output<typeof NetworkReferenceSchema>;

/** An exposure's settings: whatever its gateway reads, beside what the exposure itself declares. */
export const ExposureParamsSchema = z.record(z.string().max(120), z.json());
export type ExposureParams = z.output<typeof ExposureParamsSchema>;

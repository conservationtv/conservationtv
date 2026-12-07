import { posix } from 'node:path';
import { z } from 'zod';

const SegmentSchema = z
  .string()
  .regex(/^[A-Za-z0-9][\w.+-]*$/, 'A letter or digit, then letters, digits and . _ + - only');
export type Segment = z.output<typeof SegmentSchema>;

const InnerPathSchema = z
  .string()
  .min(1)
  .refine(path => !posix.isAbsolute(path) && !path.split(/[\\/]/).includes('..'), 'A relative path inside the archive');
export type InnerPath = z.output<typeof InnerPathSchema>;

/** One platform's download: where it is, and the checksum it must match before anything unpacks or runs it. */
export const ArtifactSchema = z.object({
  url: z.url(),
  checksum: z.string().regex(/^sha(256|512):[0-9a-f]+$/),
  format: z.string().min(1),
  path: InnerPathSchema.optional()
});
export type Artifact = z.output<typeof ArtifactSchema>;

export const ManifestSchema = z.object({
  name: SegmentSchema,
  version: SegmentSchema,
  artifacts: z.record(z.string(), ArtifactSchema)
});
export type Manifest = z.output<typeof ManifestSchema>;

export function platform(): string {
  return `${process.platform}-${process.arch}`;
}

export function artifactFor(manifest: Manifest): Required<Artifact> {
  const key = platform();
  const artifact = manifest.artifacts[key];
  if (artifact === undefined) throw new Error(`No ${manifest.name} ${manifest.version} download for ${key}`);
  const executable = process.platform === 'win32' ? `${manifest.name}.exe` : manifest.name;
  return {
    ...artifact,
    path: artifact.path ?? executable
  };
}

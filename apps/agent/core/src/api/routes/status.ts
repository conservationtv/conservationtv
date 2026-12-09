import { versionMismatch, operationVersion } from '@conservationtv/versioned-api/server';
import { Hono } from 'hono';
import { describeRoute } from 'hono-openapi';
import { useEncoderProbe } from '../../binaries/encoder.ts';
import { useSystem } from '../../system/system.ts';

// Whether the agent is up, and from version 2 what its operators should know of how it is running: so far, that sizes
// it makes are encoded in software (binaries/encoder.ts), which costs about a core for each size while watched, and
// which no hardware encoder on the machine would.

/** Something the agent's operators should know of how it is running. */
interface StatusWarning {
  code: 'software_encoding';
  message: string;
  /** The exposures it concerns. */
  exposureIds: string[];
}

/** What the agent should warn of now, from what it publishes and what its publisher says of its encoder. */
function warnings(): StatusWarning[] {
  const system = useSystem();
  const encoder = useEncoderProbe();
  const report = encoder.current;
  const publishers = system.spec().streams?.publishers ?? [];
  const made = publishers.filter(publisher => (publisher.sizes?.transcoded.length ?? 0) > 0);
  if (report === undefined || report.hardware || made.length === 0) return [];
  const sizes = [...new Set(made.flatMap(publisher => publisher.sizes!.transcoded.map(size => size.shortSide)))];
  const named = sizes
    .sort((a, b) => b - a)
    .map(size => `${size}p`)
    .join(', ');
  const message =
    `Sizes this agent makes (${named}) are encoded in software (${report.encoder ?? 'no encoder'}): about a CPU ` +
    'core for each size while it is watched. This machine has no hardware H.264 encoder the moq CLI can use.';
  return [{ code: 'software_encoding', message, exposureIds: made.map(publisher => publisher.exposureId) }];
}

export default new Hono()
  .get(
    '/',
    describeRoute({
      operationId: 'status.get',
      ...operationVersion(1),
      summary: 'Read the agent status',
      description: 'Whether the agent is up and serving requests.',
      responses: {
        200: { description: 'The agent is serving requests' },
        412: versionMismatch
      }
    }),
    c => {
      c.header('Cache-Control', 'no-store');
      return c.json({ status: 'ok' as const }, 200);
    }
  )
  .get(
    '/',
    describeRoute({
      operationId: 'status.get',
      ...operationVersion(2),
      summary: 'Read the agent status',
      description:
        'Whether the agent is up and serving requests, and what its operators should know of how it is running (`warnings`): `software_encoding` when sizes it makes for exposures (`exposureIds`) are encoded in software, about a CPU core for each size while it is watched, since the machine has no hardware H.264 encoder its publisher can use.',
      responses: {
        200: { description: 'The agent is serving requests' },
        412: versionMismatch
      }
    }),
    c => {
      c.header('Cache-Control', 'no-store');
      return c.json({ status: 'ok' as const, warnings: warnings() }, 200);
    }
  );

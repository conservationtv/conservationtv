import { mkdirSync, writeFileSync } from 'node:fs';
import {
  CAMERA_AXES,
  CAMERA_GRANT_ALGORITHM,
  CAMERA_GRANT_CLAIM,
  CAMERA_GRANT_HEADER,
  CAMERA_GRANT_PRIORITIES,
  CAMERA_MOVES,
  CameraGrantSchema,
  MAX_ALIASES,
  MAX_ALIAS_LENGTH
} from '@conservationtv/cameras';
import {
  CARRY_RESULTS,
  CHAT_AUDIENCES,
  CHAT_COMMAND_REASONS,
  CHAT_COMMAND_STATUSES,
  STANDARD_COMMANDS,
  STANDARD_GROUPS,
  STANDARD_TARGETS
} from '@conservationtv/chat';
import * as moq from '@conservationtv/moq-generation';
import { AGENT_PLAYS, AGENT_PULLS, AGENT_SENDS, BROWSER_PLAYS, PROTOCOLS } from '@conservationtv/protocols';
import {
  SUBJECT_KINDS,
  cameraMetrics,
  channelMetrics,
  forwardMetrics,
  machineMetrics,
  pathMetrics,
  previewMetrics,
  programMetrics,
  recorderMetrics,
  relayMetrics,
  uplinkMetrics
} from '@conservationtv/reports';
import { CtvStream } from '@conservationtv/shows/ctv-stream';
import { z } from 'zod';

// What the studio and the agent share, as JSON for any language to read: tables of data (`*.json`), and the schemas of
// values that cross no API contract (`*.schema.json`). Each is emitted from the TypeScript that defines it, so that
// stays the one source; `pnpm generate` writes them again, and signoff/generated fails when they are stale. The Rust
// crate (rust/) generates its constants and types from these files at build time.

const out = new URL('../json/', import.meta.url);
mkdirSync(out, { recursive: true });

/** Writes one file, formatted as oxfmt would leave it. */
function write(name: string, value: unknown) {
  writeFileSync(new URL(name, out), `${JSON.stringify(value, null, 2)}\n`);
}

write('protocols.json', {
  protocols: PROTOCOLS,
  agentPulls: AGENT_PULLS,
  agentPlays: AGENT_PLAYS,
  agentSends: AGENT_SENDS,
  browserPlays: BROWSER_PLAYS
});

write('reports.json', {
  subjectKinds: SUBJECT_KINDS,
  metrics: {
    path: pathMetrics,
    relay: relayMetrics,
    uplink: uplinkMetrics,
    machine: machineMetrics,
    camera: cameraMetrics,
    program: programMetrics,
    forward: forwardMetrics,
    preview: previewMetrics,
    recorder: recorderMetrics,
    channel: channelMetrics
  }
});

write('chat.json', {
  audiences: CHAT_AUDIENCES,
  statuses: CHAT_COMMAND_STATUSES,
  reasons: CHAT_COMMAND_REASONS,
  carryResults: CARRY_RESULTS,
  standardTargets: STANDARD_TARGETS,
  standardGroups: STANDARD_GROUPS,
  standardCommands: STANDARD_COMMANDS
});

write('cameras.json', {
  moves: CAMERA_MOVES,
  axes: CAMERA_AXES,
  grant: {
    claim: CAMERA_GRANT_CLAIM,
    header: CAMERA_GRANT_HEADER,
    algorithm: CAMERA_GRANT_ALGORITHM,
    priorities: CAMERA_GRANT_PRIORITIES
  },
  aliases: { maxLength: MAX_ALIAS_LENGTH, maxCount: MAX_ALIASES }
});

write('moq.json', {
  generation: moq.MOQ_GENERATION,
  relayVersion: moq.MOQ_RELAY_VERSION,
  relayImage: moq.MOQ_RELAY_IMAGE,
  cliVersion: moq.MOQ_CLI_VERSION,
  wire: moq.MOQ_WIRE
});

/** A schema as JSON Schema, describing what is parsed (`input`), with its definitions inline. */
function jsonSchema(schema: z.ZodType) {
  return z.toJSONSchema(schema, { io: 'input', target: 'draft-2020-12' });
}

write('camera-grant.schema.json', { title: 'CameraGrant', ...jsonSchema(CameraGrantSchema) });
write('ctv-stream.schema.json', { title: 'CtvStreamProps', ...jsonSchema(CtvStream.definition.props) });

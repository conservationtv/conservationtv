import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createStore } from '@conservationtv/store';
import { getLogger } from '@logtape/logtape';
import { z } from 'zod';

const logger = getLogger(['agent', 'mediamtx', 'encoder']);
const run = promisify(execFile);

/** Which H.264 encoder the moq CLI makes sizes with on this machine (`import rtmp --size`), as `moq encoder` says. */
export const EncoderReportSchema = z.object({
  /** moq-video's name for it, such as `videotoolbox`, `vaapi` or `openh264`; null when none opens. */
  encoder: z.string().nullable(),
  /** False for openh264, in software, which costs about a core per size watched. */
  hardware: z.boolean(),
  error: z.string().optional()
});
export type EncoderReport = z.output<typeof EncoderReportSchema>;

/** How long asking the moq CLI for its encoder may take: it opens one, at a small size, and closes it. */
const ENCODER_PROBE_TIMEOUT_MS = 10_000;

/**
 * Which encoder each moq CLI the agent runs makes sizes with, asked once of each: what the agent tells its operators
 * (`status.get`, api/routes/status.ts) when sizes it makes are encoded in software.
 */
export class EncoderProbe {
  private readonly asked = new Map<string, Promise<EncoderReport | undefined>>();
  private latest: EncoderReport | undefined = undefined;

  /** What the install the agent runs now said, once it has: none before. */
  get current(): EncoderReport | undefined {
    return this.latest;
  }

  /** Ask `moq` which encoder it has, once; a failure to ask is logged, and asked again next time. */
  probe(moq: string): Promise<EncoderReport | undefined> {
    const asked = this.asked.get(moq) ?? this.ask(moq);
    this.asked.set(moq, asked);
    return asked;
  }

  private async ask(moq: string): Promise<EncoderReport | undefined> {
    try {
      const { stdout } = await run(moq, ['encoder'], { timeout: ENCODER_PROBE_TIMEOUT_MS });
      const report = EncoderReportSchema.parse(JSON.parse(stdout));
      this.latest = report;
      if (!report.hardware) logger.warn('Sizes made here are encoded in software ({encoder})', { ...report });
      return report;
    } catch (error) {
      this.asked.delete(moq);
      logger.warn('The moq CLI could not say which encoder it has: {error}', { error });
      return undefined;
    }
  }
}

/** The agent's encoder probe. The host supplies it; the status reads it with `useEncoderProbe()`. */
export const [withEncoderProbe, useEncoderProbe] = createStore<EncoderProbe>('encoderProbe');

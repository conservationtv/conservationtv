import { errors, jwtVerify, SignJWT } from 'jose';
import { STANDARD_COMMAND_NAMES } from '@conservationtv/chat';
import { z } from 'zod';
import { signingKey } from '../db/encrypted.ts';
import { useEnvironment } from '../env/env.ts';
import { ApiFailure } from '../errors.ts';

const RECEIPT_KEY_PURPOSE = 'chat-command-receipt';
const RECEIPT_ALGORITHM = 'HS256';
const RECEIPT_TYPE = 'chat-command-receipt+jwt';
const RECEIPT_CLAIM = 'chat_command_use';
const RECEIPT_LIFETIME_SECONDS = 60;

const ReceiptTurnSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('own'), commandId: z.uuid() }),
  z.strictObject({ kind: z.literal('standard'), command: z.enum(STANDARD_COMMAND_NAMES), targetId: z.uuid() })
]);
export type ReceiptTurn = z.output<typeof ReceiptTurnSchema>;

/** A planned use, as its receipt carries it. */
const ReceiptUseSchema = z.strictObject({
  turn: ReceiptTurnSchema,
  channelId: z.uuid(),
  messageId: z.string(),
  camera: z.string(),
  carried: z.string(),
  claimedAt: z.iso.datetime(),
  previous: z.iso.datetime().nullable(),
  told: z.boolean()
});
export type ReceiptUse = z.output<typeof ReceiptUseSchema>;

export function signReceipt(deviceId: string, use: ReceiptUse) {
  const environment = useEnvironment();
  const issuedAt = Math.floor(environment.clock() / 1000);
  const key = signingKey(RECEIPT_KEY_PURPOSE);
  return new SignJWT({ [RECEIPT_CLAIM]: use })
    .setProtectedHeader({ alg: RECEIPT_ALGORITHM, typ: RECEIPT_TYPE })
    .setIssuer(environment.variables.APP_URL)
    .setAudience(environment.variables.APP_URL)
    .setSubject(deviceId)
    .setJti(crypto.randomUUID())
    .setIssuedAt(issuedAt)
    .setExpirationTime(issuedAt + RECEIPT_LIFETIME_SECONDS)
    .sign(key);
}

/** The use a receipt is for: `invalid_receipt` when it is forged, lapsed, or not the device's with this ID. */
export async function verifyReceipt(receipt: string, deviceId: string) {
  const environment = useEnvironment();
  const key = signingKey(RECEIPT_KEY_PURPOSE);
  try {
    const { payload } = await jwtVerify(receipt, key, {
      algorithms: [RECEIPT_ALGORITHM],
      typ: RECEIPT_TYPE,
      issuer: environment.variables.APP_URL,
      audience: environment.variables.APP_URL,
      subject: deviceId,
      currentDate: new Date(environment.clock())
    });
    return ReceiptUseSchema.parse(payload[RECEIPT_CLAIM]);
  } catch (error) {
    if (error instanceof errors.JOSEError || error instanceof z.ZodError)
      throw new ApiFailure('invalid_receipt', { cause: error });
    throw error;
  }
}

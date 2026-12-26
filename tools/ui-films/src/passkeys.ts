import type { Page } from 'playwright';
import { answer } from './answers.ts';

// The browser's own passkey prompt isn't on the page: this stands in for it, waiting until the film answers it.

declare global {
  /** Answers the browser's own passkey prompt, which isn't on the page. */
  var filmPasskey: (() => void) | undefined;
}

/** Runs in the page: stands in for the browser's passkey prompt, which waits until the film answers it. */
function passkeys(offers: boolean) {
  const bytes = (text: string) => new TextEncoder().encode(text).buffer;
  const credential = {
    id: 'cGFzc2tleQ',
    rawId: bytes('passkey'),
    type: 'public-key',
    authenticatorAttachment: 'platform',
    getClientExtensionResults: () => ({}),
    response: {
      clientDataJSON: bytes('{}'),
      attestationObject: bytes('{}'),
      authenticatorData: bytes('{}'),
      signature: bytes('{}'),
      userHandle: null,
      getTransports: () => ['internal']
    }
  };
  const prompt = () =>
    new Promise(resolve => {
      globalThis.filmPasskey = () => resolve(credential);
    });
  Object.defineProperty(navigator, 'credentials', { value: { create: prompt, get: prompt } });
  PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable = async () => offers;
}

/** Unlocks the device at its passkey prompt, and gives the page time to hear what follows. */
export async function unlock(page: Page) {
  await page.waitForFunction(() => globalThis.filmPasskey !== undefined);
  await page.evaluate(() => globalThis.filmPasskey?.());
  await page.waitForTimeout(400);
}

/** Answers for the prompt, and for what the API is asked about it; `offers`: whether this device can keep a passkey. */
export async function answerPasskeys(page: Page, offers = true) {
  const challenge = { challenge: 'Y2hhbGxlbmdl' };
  await answer(page, 'GET', /\/passkey\/generate-authenticate-options/u, () => challenge);
  await answer(page, 'GET', /\/passkey\/generate-register-options/u, () => ({
    ...challenge,
    rp: { name: 'conservation.tv' },
    user: { id: 'dXNlcg', name: 'alex.morgan@example.org', displayName: 'Alex Morgan' },
    pubKeyCredParams: [{ type: 'public-key', alg: -7 }]
  }));
  await answer(page, 'POST', /\/passkey\/verify-registration/u, () => ({ id: 'one', credentialID: 'cGFzc2tleQ' }));
  await page.addInitScript(passkeys, offers);
}

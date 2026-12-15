// One MoQ generation for the whole platform: upstream (moq-dev/moq) releases the relay, the CLI and the JS packages
// under one minor, and every hop has to be of it for what we build on lite-07 (in-band renewal, seamless resume, stats
// bucket listings) to hold. Raise these together with the `@moq/*` entries in pnpm-workspace.yaml's catalog, in one
// commit; scripts/check-moq-generation.ts fails when anything in the repository disagrees.

/** The MoQ generation every part of the platform runs: upstream's minor. */
export const MOQ_GENERATION = '0.22';

/** The relay release at that generation. */
export const MOQ_RELAY_VERSION = '0.22.1';

/** The relay image by tag, as a reader would write it. */
export const MOQ_RELAY_TAG = `moqdev/moq-relay:${MOQ_RELAY_VERSION}`;

/** The relay image the fleet runs: stock upstream, pinned by its multi-platform index digest. */
export const MOQ_RELAY_IMAGE = `${MOQ_RELAY_TAG}@sha256:11f3dbec462a1c94c89d34deec1b906e0908e001974e42e97455e3615668aaf7`;

/** Our build of the CLI at that generation: conservationtv/moq, released at tag `v<this>`. */
export const MOQ_CLI_VERSION = '0.22.2-ctv.1';

/** The wire version every hop speaks. Relays listen and dial with only it, and the CLI offers only it. */
export const MOQ_WIRE = 'moq-lite-07';

// Where the desktop apps getting started offers are downloaded, and which suits the computer this browser is on. Each
// is attached to the repository's GitHub releases under a name without its version as well as with it
// (.github/workflows/release.yml, simulator-release.yml), so these links always reach the newest: the agent's from the
// repository's latest release, which is always its newest `vX.Y.Z`, and the simulator's from `simulator-latest`, a
// release kept for the purpose, since its own releases are never the latest.

const RELEASES = 'https://github.com/conservationtv/conservationtv/releases';

/** A computer a desktop app is made for. */
export type Platform = 'macos' | 'windows' | 'linux';

/** Every platform, in the order they are offered. */
export const PLATFORMS: readonly Platform[] = ['macos', 'windows', 'linux'];

export const PLATFORM_NAMES = { macos: 'macOS', windows: 'Windows', linux: 'Linux' } as const satisfies Record<
  Platform,
  string
>;

/** One download of an app: for which computer, where, and what it is when there is more than one. */
export interface Download {
  platform: Platform;
  url: string;
  /** What this download is, beside its platform: an installer, a package. */
  label?: string;
}

/**
 * The agent's desktop app, the connector most people start with: made for macOS only so far. The others run the agent
 * on a server, with Docker, until theirs are made.
 */
export const AGENT_DOWNLOADS: readonly Download[] = [
  // Its name before it was the connector, which every release still carries: v2.1.0 and earlier have no other.
  { platform: 'macos', url: `${RELEASES}/latest/download/Conservation.tv-Agent-macos.zip` }
];

/** The camera simulator's desktop app, for every platform. */
export const SIMULATOR_DOWNLOADS: readonly Download[] = [
  { platform: 'macos', url: `${RELEASES}/download/simulator-latest/Conservation.tv-Camera-Simulator-macos.zip` },
  {
    platform: 'windows',
    url: `${RELEASES}/download/simulator-latest/Conservation.tv-Camera-Simulator-windows-x64-setup.exe`,
    label: 'Installer'
  },
  {
    platform: 'linux',
    url: `${RELEASES}/download/simulator-latest/Conservation.tv-Camera-Simulator-linux-x64.AppImage`,
    label: 'AppImage'
  },
  {
    platform: 'linux',
    url: `${RELEASES}/download/simulator-latest/Conservation.tv-Camera-Simulator-linux-x64.deb`,
    label: 'Debian package'
  }
];

/** The agent's image, as Docker runs it on a server: `publisher` also draws and sends out a show. */
export const AGENT_IMAGE = 'ghcr.io/conservationtv/agent:publisher';

/** What Chromium's client hints say of the platform, where the browser gives them. */
interface UserAgentData {
  platform?: string;
}

/** A navigator that may give client hints. */
interface HintingNavigator extends Navigator {
  userAgentData?: UserAgentData;
}

/** What the browser says it runs on, lowercase: its client hint where it gives one, its user agent otherwise. */
function platformSaid(): string {
  // SAFETY: `userAgentData` is optional on the extended type, so a browser without client hints reads as undefined.
  const hinting = navigator as HintingNavigator;
  return (hinting.userAgentData?.platform ?? navigator.userAgent).toLowerCase();
}

/** Whether the browser is on a phone or a tablet: iPads say they are Macs, but one that takes touch isn't. */
function isHandheld(said: string): boolean {
  return /iphone|ipad|android/.test(said) || (said.includes('mac') && navigator.maxTouchPoints > 1);
}

/**
 * The platform this browser runs on; none for a phone or a tablet, or one it doesn't say, where there is nothing to
 * suggest.
 */
export function thisPlatform(): Platform | undefined {
  const said = platformSaid();
  if (isHandheld(said)) return undefined;
  if (said.includes('mac')) return 'macos';
  if (said.includes('win')) return 'windows';
  if (said.includes('linux') || said.includes('x11')) return 'linux';
  return undefined;
}

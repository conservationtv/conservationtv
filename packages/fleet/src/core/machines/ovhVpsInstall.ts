/**
 * Run by `OvhVpsMachine` as a local command, `node ovhVpsInstall.js install|describe`, and kept free of Pulumi so that
 * it runs as a plain Node script. Both actions print one JSON `Installed` on stdout.
 *
 * - `describe` reads the VPS's addresses and changes nothing.
 * - `install` reinstalls the VPS from the image named `FLEET_OVH_IMAGE`, with `FLEET_OVH_PUBLIC_KEY` for the image's
 *   user and `FLEET_OVH_FIRST_BOOT` as the script its first boot runs, and waits for it to finish. Everything on the
 *   VPS is erased.
 *
 * It signs in as an OVH service account: `OVH_CLIENT_ID` and `OVH_CLIENT_SECRET`, on `OVH_ENDPOINT` (`ovh-eu` unless
 * set). OVHcloud US is a company of its own, whose accounts and API are apart from the rest of OVH's, so a VPS there
 * (`….vps.ovh.us`) is reached on `ovh-us` with `OVH_US_CLIENT_ID` and `OVH_US_CLIENT_SECRET` instead.
 * An IAM policy gives each account its rights; it needs `vps:apiovh:get`, `vps:apiovh:ips/get`,
 * `vps:apiovh:images/available/get`, `vps:apiovh:tasks/get` and `vps:apiovh:rebuild` on each VPS.
 */

interface Endpoint {
  api: string;
  token: string;
}

const ENDPOINTS = new Map<string, Endpoint>([
  ['ovh-eu', { api: 'https://eu.api.ovh.com/1.0', token: 'https://www.ovh.com/auth/oauth2/token' }],
  ['ovh-ca', { api: 'https://ca.api.ovh.com/1.0', token: 'https://ca.ovh.com/auth/oauth2/token' }],
  ['ovh-us', { api: 'https://api.us.ovhcloud.com/1.0', token: 'https://us.ovhcloud.com/auth/oauth2/token' }]
]);
const INSTALL_TIMEOUT_MS = 30 * 60 * 1000;
const POLL_MS = 10 * 1000;
/** OVH's API answers reads with a 500 for a minute or so at a time. */
const READ_ATTEMPTS = 8;
const RETRY_MS = 10 * 1000;

/** The body of `POST /vps/{serviceName}/rebuild`. */
interface RebuildRequest {
  imageId: string;
  publicSshKey: string;
  postInstallScript: string;
  doNotSendPassword: boolean;
}

interface Task {
  id: number;
  state: string;
}

interface Vps {
  state: string;
}

interface Image {
  id: string;
  name: string;
}

interface AccessToken {
  access_token: string;
}

/** What `OvhVpsMachine` reads back. */
export interface Installed {
  ipv4: string;
  ipv6?: string;
}

/** The API a VPS is reached on, and the variables holding the service account for it. */
interface Account {
  endpoint: string;
  clientId: string;
  clientSecret: string;
}

/** A US VPS belongs to an OVHcloud US account; any other to the account on `OVH_ENDPOINT`. */
function accountFor(vps: string): Account {
  return vps.endsWith('.ovh.us')
    ? { endpoint: 'ovh-us', clientId: 'OVH_US_CLIENT_ID', clientSecret: 'OVH_US_CLIENT_SECRET' }
    : {
        endpoint: process.env.OVH_ENDPOINT ?? 'ovh-eu',
        clientId: 'OVH_CLIENT_ID',
        clientSecret: 'OVH_CLIENT_SECRET'
      };
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set.`);
  return value;
}

/** A failure on OVH's side, which a read may be tried again after. A rebuild is never sent twice. */
class OvhServerError extends Error {}

class OvhApi {
  private constructor(
    private readonly base: string,
    private readonly accessToken: string
  ) {}

  /** Signs in as the service account in the environment that holds `vps`. */
  public static async signIn(vps: string): Promise<OvhApi> {
    const account = accountFor(vps);
    const name = account.endpoint;
    const endpoint = ENDPOINTS.get(name);
    if (!endpoint) throw new Error(`OVH_ENDPOINT "${name}" is not one of ${[...ENDPOINTS.keys()].join(', ')}.`);
    const response = await fetch(endpoint.token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: required(account.clientId),
        client_secret: required(account.clientSecret),
        scope: 'all'
      })
    });
    if (!response.ok) throw new Error(`OVH sign-in failed (${response.status}): ${await response.text()}`);
    // SAFETY: a successful client-credentials response carries `access_token` (RFC 6749 §5.1).
    const token = (await response.json()) as AccessToken;
    return new OvhApi(endpoint.api, token.access_token);
  }

  /** Reads `path`, again after a pause when OVH's side fails. */
  public async get<T>(path: string): Promise<T> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.call<T>('GET', path);
      } catch (error) {
        if (!(error instanceof OvhServerError) || attempt === READ_ATTEMPTS) throw error;
        await new Promise(resolve => setTimeout(resolve, RETRY_MS));
      }
    }
  }

  public post<T>(path: string, body: RebuildRequest): Promise<T> {
    return this.call<T>('POST', path, JSON.stringify(body));
  }

  private async call<T>(method: string, path: string, body?: string): Promise<T> {
    const response = await fetch(`${this.base}${path}`, {
      method,
      headers: { Authorization: `Bearer ${this.accessToken}`, 'Content-Type': 'application/json' },
      body
    });
    const text = await response.text();
    if (!response.ok) {
      const message = `OVH ${method} ${path} failed (${response.status}): ${text}`;
      throw response.status >= 500 ? new OvhServerError(message) : new Error(message);
    }
    // SAFETY: every caller names the type OVH's API documents for the path.
    return JSON.parse(text) as T;
  }
}

async function describe(api: OvhApi, vps: string): Promise<Installed> {
  const ips = await api.get<string[]>(`/vps/${vps}/ips`);
  const ipv4 = ips.find(ip => !ip.includes(':'));
  if (!ipv4) throw new Error(`VPS ${vps} has no IPv4 address.`);
  return { ipv4, ipv6: ips.find(ip => ip.includes(':')) };
}

/** The id of the image OVH offers this VPS under `name`: ids differ by datacentre. */
async function imageId(api: OvhApi, vps: string, name: string): Promise<string> {
  const ids = await api.get<string[]>(`/vps/${vps}/images/available`);
  const images = await Promise.all(ids.map(id => api.get<Image>(`/vps/${vps}/images/available/${id}`)));
  const image = images.find(candidate => candidate.name === name);
  if (!image) {
    const names = images.map(candidate => candidate.name).sort();
    throw new Error(`VPS ${vps} offers no image named "${name}". It offers: ${names.join(', ')}.`);
  }
  return image.id;
}

/** Waits for the rebuild task to finish and the VPS to be running again. */
async function waitForRebuild(api: OvhApi, vps: string, task: Task): Promise<void> {
  const deadline = Date.now() + INSTALL_TIMEOUT_MS;
  while (Date.now() < deadline) {
    // The task ends done, error or cancelled; a done task's VPS may still be booting.
    await new Promise(resolve => setTimeout(resolve, POLL_MS));
    const { state } = await api.get<Task>(`/vps/${vps}/tasks/${task.id}`);
    if (state === 'error' || state === 'cancelled') throw new Error(`Reinstalling ${vps} ended ${state}.`);
    if (state !== 'done') continue;
    const running = await api.get<Vps>(`/vps/${vps}`);
    if (running.state === 'running') return;
  }
  throw new Error(`Reinstalling ${vps} did not finish within ${INSTALL_TIMEOUT_MS / 60_000} minutes.`);
}

async function install(api: OvhApi, vps: string): Promise<Installed> {
  const image = required('FLEET_OVH_IMAGE');
  const task = await api.post<Task>(`/vps/${vps}/rebuild`, {
    imageId: await imageId(api, vps, image),
    publicSshKey: required('FLEET_OVH_PUBLIC_KEY').trim(),
    postInstallScript: required('FLEET_OVH_FIRST_BOOT'),
    doNotSendPassword: true
  });
  process.stderr.write(`Reinstalling ${vps} from ${image}\n`);
  await waitForRebuild(api, vps, task);
  return describe(api, vps);
}

async function main(): Promise<void> {
  const action = process.argv[2];
  if (action !== 'install' && action !== 'describe') throw new Error('Usage: ovhVpsInstall.js install|describe');
  const vps = required('FLEET_OVH_SERVICE');
  const api = await OvhApi.signIn(vps);
  const installed = action === 'install' ? await install(api, vps) : await describe(api, vps);
  process.stdout.write(`${JSON.stringify(installed)}\n`);
}

if (require.main === module) {
  main().catch((error: Error) => {
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  });
}

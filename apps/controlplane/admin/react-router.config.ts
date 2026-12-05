import { cp, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Config } from '@react-router/dev/config';

/** Where the gatekeeper Worker serves its static assets from (its vite.config.ts `publicDir`), beneath /admin/. */
const GATEKEEPER_ASSETS = resolve(import.meta.dirname, '../gatekeeper/.admin/admin');

// Framework mode as a single-page app beneath /admin/: the admin API is the gatekeeper Worker's own, so there is no
// server here. Nothing is pre-rendered, so the build writes the root's HydrateFallback into build/client/index.html,
// which the Worker serves for every page under /admin/ that isn't an asset. Once built, the client is copied into the
// gatekeeper's assets, replacing what was there.
export default {
  appDirectory: 'src',
  basename: '/admin/',
  ssr: false,
  async buildEnd() {
    await rm(GATEKEEPER_ASSETS, { recursive: true, force: true });
    await cp(resolve(import.meta.dirname, 'build/client'), GATEKEEPER_ASSETS, { recursive: true });
  }
} satisfies Config;

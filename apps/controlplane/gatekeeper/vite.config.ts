import { cloudflare } from '@cloudflare/vite-plugin';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [cloudflare()],
  // The Worker's static assets: the admin UI, which apps/controlplane/admin builds into .admin/admin/.
  publicDir: '.admin',
  // Clear of the studio's web app (6420) and API (6421), which registers this exchange URL as its audience.
  // The local relays, in Docker, call it by the host's name there (docker-compose.yml), which Vite refuses unless told.
  server: { port: 6422, allowedHosts: ['host.docker.internal'] }
});

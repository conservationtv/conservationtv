import { bindings, defineConfig } from 'cf/config';
import * as entrypoint from './src/worker/index.ts' with { type: 'cf-worker' };

export default defineConfig({
  worker: {
    name: 'review',
    compatibilityDate: '2026-09-25',
    compatibilityFlags: ['nodejs_compat'],
    entrypoint,
    domains: ['review.tools.conservation.tv'],
    assets: { notFoundHandling: 'single-page-application', runWorkerFirst: ['/api/*'] },
    env: {
      GITHUB_REPOSITORY: bindings.text('conservationtv/conservationtv'),
      /**
       * A fine-grained token with read access to public repositories only, so GitHub's rate limit is the token's own
       * 5,000 requests an hour, not 60 shared by every Worker on the same egress address. Everything read is public;
       * an empty token reads anonymously. See .dev.vars.example.
       */
      GITHUB_TOKEN: bindings.secret(),
      GITHUB_CLIENT_ID: bindings.secret(),
      GITHUB_CLIENT_SECRET: bindings.secret(),
      RESULTS: bindings.r2({ name: 'review-results' }),
      /** Grafana Cloud, whose traces show how each service did around a deploy. Empty, deploys show without them. */
      GRAFANA_URL: bindings.text('https://valiantlagoon729.grafana.net'),
      GRAFANA_TOKEN: bindings.secret(),
      /**
       * A T3 scheduled task's webhook that starts an agent signing a pull request off (pnpm signoff, fixing what fails).
       * Its URL is its only credential, so it is a secret, and only the Worker calls it. Empty, no agent buttons show.
       */
      AGENT_HOOK_URL: bindings.secret(),
      AGENT_COMMENT_HOOK_URL: bindings.secret(),
      AGENT_OPERATORS: bindings.text('changesbyjames'),
      SESSION_SECRET: bindings.secret()
    }
  }
});

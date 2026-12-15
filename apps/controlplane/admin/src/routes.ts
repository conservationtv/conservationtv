import { index, layout, route, type RouteConfig } from '@react-router/dev/routes';

// Beneath /admin/ (react-router.config.ts `basename`): the gatekeeper Worker answers every one of these paths with
// index.html, behind Cloudflare Access.
export default [
  layout('./routes/admin-layout.tsx', [
    index('./routes/home.tsx'),
    // What is live: the relays gatekeeper places on, and the sessions on them.
    route('relays', './routes/relays.tsx'),
    route('sessions', './routes/sessions.tsx'),
    // The Iroh relays devices find each other through: the one in use, and those standing by.
    route('iroh', './routes/iroh.tsx'),
    // Who may exchange for credentials, and what they were granted.
    route('consumers', './routes/consumers.tsx'),
    route('grants', './routes/grants.tsx'),
    // Each organisation's usage, and the limits on it.
    route('usage', './routes/usage.tsx'),
    route('quotas', './routes/quotas.tsx'),
    route('*', './routes/not-found.tsx')
  ])
] satisfies RouteConfig;

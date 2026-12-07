import { index, layout, route, type RouteConfig } from '@react-router/dev/routes';

// Beneath /admin/ (react-router.config.ts `basename`): the gatekeeper Worker answers every one of these paths with
// index.html, behind Cloudflare Access.
export default [
  layout('./routes/admin-layout.tsx', [
    index('./routes/home.tsx'),
    route('relays', './routes/relays.tsx'),
    route('sessions', './routes/sessions.tsx'),
    route('consumers', './routes/consumers.tsx'),
    route('grants', './routes/grants.tsx'),
    route('usage', './routes/usage.tsx'),
    route('quotas', './routes/quotas.tsx'),
    route('*', './routes/not-found.tsx')
  ])
] satisfies RouteConfig;

import { index, layout, route, type RouteConfig } from '@react-router/dev/routes';

export default [
  layout('./routes/site-layout.tsx', [
    index('./routes/about.tsx'),
    route('docs', './routes/docs-layout.tsx', [index('./routes/docs.tsx'), route('*', './routes/doc.tsx')])
  ]),
  layout('./routes/authenticated-layout.tsx', [
    layout('./routes/app-layout.tsx', [
      layout('./routes/page-layout.tsx', [
        route('organisations', './routes/home.tsx'),
        route('organisations/new', './routes/organisation-new.tsx'),
        route('account', './routes/account.tsx')
      ]),
      route('organisations/:organisationId', './routes/organisation-layout.tsx', [
        index('./routes/organisation-home.tsx'),
        route('controls', './routes/controls.tsx'),
        route('live', './routes/go-live.tsx'),
        route('streams', './routes/streams.tsx'),
        route('streams/new', './routes/stream-new.tsx'),
        route('streams/:streamId', './routes/stream.tsx'),
        route('shows', './routes/shows.tsx', [route('new', './routes/show-new.tsx')]),
        route('shows/:showId', './routes/show.tsx'),
        route('outputs', './routes/outputs.tsx', [route('new', './routes/output-new.tsx')]),
        route('outputs/:outputId', './routes/output.tsx'),
        route('channels', './routes/channels.tsx', [route('rtmp/new', './routes/channel-rtmp-new.tsx')]),
        route('chat-commands', './routes/chat-commands.tsx', [route('new', './routes/chat-command-new.tsx')]),
        layout('./routes/infrastructure-layout.tsx', [
          route('agents', './routes/agents.tsx', [route('new', './routes/agent-new.tsx')]),
          route('gateways', './routes/gateways.tsx', [
            route('new', './routes/gateway-new.tsx'),
            route('new/irlrelays', './routes/gateway-new-relay.tsx'),
            route('new/cloudflare-moq', './routes/gateway-new-cloudflare-moq.tsx')
          ]),
          route('publishers', './routes/publishers.tsx'),
          route('devices', './routes/devices.tsx'),
          route('networks', './routes/networks.tsx', [route('new', './routes/network-new.tsx')])
        ]),
        route('agents/:agentId', './routes/agent.tsx'),
        // The cameras, each with the stream it came with, and the streams that are published to instead.
        route('cameras', './routes/cameras.tsx', [route('new', './routes/camera-new.tsx')]),
        route('cameras/:cameraId', './routes/camera.tsx'),
        route('settings', './routes/settings-layout.tsx', [
          index('./routes/settings-general.tsx'),
          route('members', './routes/settings-members.tsx', [route('invite', './routes/settings-members-invite.tsx')]),
          route('roles', './routes/settings-roles.tsx')
        ])
      ])
    ]),
    route('invitations/:invitationId', './routes/invitation.tsx')
  ]),
  route('sign-in', './routes/sign-in.tsx'),
  route('device', './routes/device.tsx'),
  route('*', './routes/not-found.tsx')
] satisfies RouteConfig;

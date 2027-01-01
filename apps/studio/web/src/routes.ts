import { index, layout, route, type RouteConfig } from '@react-router/dev/routes';

export default [
  // The public site, under one header that stays put from page to page.
  layout('./routes/site-layout.tsx', [
    // The homepage: what conservation.tv is, with a way into the app.
    index('./routes/about.tsx'),
    // The documents under apps/studio/docs, pre-rendered like the homepage: the list, and each at its id.
    route('docs', './routes/docs-layout.tsx', [index('./routes/docs.tsx'), route('*', './routes/doc.tsx')])
  ]),
  // Everything under this layout is signed in: it checks the session once, before rendering any of it.
  layout('./routes/authenticated-layout.tsx', [
    // The app's rail, around everything that lives in the app.
    layout('./routes/app-layout.tsx', [
      // Pages that aren't in an organisation scroll as one page in the app's pane.
      layout('./routes/page-layout.tsx', [
        route('organisations', './routes/home.tsx'),
        route('organisations/new', './routes/organisation-new.tsx'),
        // The signed-in account: its profile, how it signs in, and the organisations it is in or invited to.
        route('account', './routes/account.tsx')
      ]),
      // An organisation's section sidebar, around its pages: everything under it is in that organisation.
      route('organisations/:organisationId', './routes/organisation-layout.tsx', [
        index('./routes/organisation-home.tsx'),
        // Where a new organisation opens: from nothing to a show going out, a step at a time.
        route('get-started', './routes/get-started.tsx'),
        // Operating the organisation's cameras: one on screen with its controls, the others beside it to swap to.
        route('controls', './routes/controls.tsx'),
        // Going live from this browser, a phone's or a computer's: a button in the overview's header.
        route('live', './routes/go-live.tsx'),
        // A stream's own page: a camera's, reached from the camera, or one that is published to. The list of them
        // is the cameras page, which `streams` leads to.
        route('streams', './routes/streams.tsx'),
        route('streams/new', './routes/stream-new.tsx'),
        route('streams/:streamId', './routes/stream.tsx'),
        // The organisation's shows: what is on screen, each composed from its streams.
        route('shows', './routes/shows.tsx', [route('new', './routes/show-new.tsx')]),
        route('shows/:showId', './routes/show.tsx'),
        // What goes out: each output is OBS on one agent, with its programme, forwards, previews and recorder, its
        // scenes driven by the show it follows or from outside the studio.
        route('outputs', './routes/outputs.tsx', [route('new', './routes/output-new.tsx')]),
        route('outputs/:outputId', './routes/output.tsx'),
        // Where outputs go out to: Twitch channels and RTMP destinations.
        route('channels', './routes/channels.tsx', [route('rtmp/new', './routes/channel-rtmp-new.tsx')]),
        // What viewers can ask for in those channels' chat: the standard camera, layout and audio commands, and
        // replies.
        route('chat-commands', './routes/chat-commands.tsx', [route('new', './routes/chat-command-new.tsx')]),
        // What the cameras and broadcasts run on, as one page under a line of tabs: each tab is a list at the address
        // it always had. Adding one is a dialog routed over its list, at `new`, so it can be linked to.
        layout('./routes/infrastructure-layout.tsx', [
          route('connectors', './routes/agents.tsx', [route('new', './routes/agent-new.tsx')]),
          route('gateways', './routes/gateways.tsx', [
            route('new', './routes/gateway-new.tsx'),
            route('new/irlrelays', './routes/gateway-new-relay.tsx'),
            route('new/cloudflare-moq', './routes/gateway-new-cloudflare-moq.tsx')
          ]),
          route('publishers', './routes/publishers.tsx'),
          route('devices', './routes/devices.tsx'),
          route('networks', './routes/networks.tsx', [route('new', './routes/network-new.tsx')])
        ]),
        route('connectors/:agentId', './routes/agent.tsx'),
        // Where connectors were before they were called that.
        route('agents/*', './routes/agents-moved.tsx'),
        // The cameras, each with the stream it came with, and the streams that are published to instead.
        route('cameras', './routes/cameras.tsx', [route('new', './routes/camera-new.tsx')]),
        route('cameras/:cameraId', './routes/camera.tsx'),
        // The organisation itself, under its own tabs.
        route('settings', './routes/settings-layout.tsx', [
          index('./routes/settings-general.tsx'),
          route('members', './routes/settings-members.tsx', [route('invite', './routes/settings-members-invite.tsx')]),
          route('roles', './routes/settings-roles.tsx')
        ])
      ])
    ]),
    // The page an emailed invitation's link opens, carrying its one-time code.
    route('invitations/:invitationId', './routes/invitation.tsx')
  ]),
  route('sign-in', './routes/sign-in.tsx'),
  route('device', './routes/device.tsx'),
  route('*', './routes/not-found.tsx')
] satisfies RouteConfig;

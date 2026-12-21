# High availability on site

A site can keep a second agent ready for each job, so that losing a machine interrupts the programme for seconds
rather than until someone arrives. The target is a programme back within 30 seconds of any one machine, process or
cable failing on site. The relays, the controlplane and the studio API are outside this: they are taken as working.

Two kinds of work move between agents:

- **A network's active agent**, which runs the camera gateway and camera control. Any other agent on the network
  with a priority above zero stands by for it; the highest priority among those answering takes over.
- **An output**, which renders and publishes a show. An output has at most one standby agent, set on the output's
  page (`organisations.outputs.setStandby`). An agent stands by for one output at most, and not for the one it runs.

Neither moves back by itself. When the first agent returns it finds itself the standby and stops what it ran. Two
agents can run the same work for a short while around a move; nothing fences the old holder.

## Who decides

Each organisation has one controller, a Durable Object named by the organisation's ID
([apps/studio/api/src/control/host.ts](../apps/studio/api/src/control/host.ts)). It is the one place that decides
which device holds which work, and it records every decision with its cause (`decision` table: `quiet` when a holder
stopped answering, `command` when someone changed it). The plan (`src/plan`) stays stateless: given those decisions,
it says what each device does.

The decision itself is a pure function
([apps/studio/api/src/control/decide.ts](../apps/studio/api/src/control/decide.ts)) of the site as the database has
it and how long each agent has gone unheard.

## Attendance

Every agent keeps a WebSocket open to its organisation's controller (`deviceController.follow`) and is heard on it
every 3 seconds.

| Message         | From                                   | Effect                                                       |
| --------------- | -------------------------------------- | ------------------------------------------------------------ |
| `ping`          | an agent that only holds work          | answered by the runtime, the object stays asleep             |
| `watch`         | an agent that stands by, or a web page | wakes the object: it decides, and notices who has gone       |
| `role`          | the controller, to an agent            | whether to send `watch`, and how often to send one otherwise |
| `configuration` | the controller, to an agent            | ask for your configuration now                               |
| `changed`       | the controller, to a web page          | something changed: read again                                |

An agent that has never attended is left alone: nothing is taken from it and nothing it reported is ended, since
its silence says nothing (an agent from before the controller, or a network that carries no WebSockets). A site only
has failover once its agents attend.

There is no alarm and no cron. The clock is whoever is connected: a standby's `watch` every 3 seconds, every other
agent's occasional `watch` (about one a minute per organisation), and each open studio page's every 15 seconds.

| Time                     | Value | Meaning                                                                |
| ------------------------ | ----- | ---------------------------------------------------------------------- |
| `TAKEOVER_AFTER_MS`      | 10 s  | a holder unheard this long loses its work to an asking standby         |
| `GONE_AFTER_MS`          | 30 s  | an agent unheard this long has what it reported ended                  |
| Configuration ask        | 5 min | how often an agent asks unprompted; otherwise on the controller's word |
| Gateway endpoint renewal | 5 min | against a 15 minute lease                                              |
| Quiet report interval    | 3 min | how often an agent repeats an unchanged report (opinions hold 12 min)  |

## Changes are pushed

Anything that changes what an agent should do must tell the controller (`announce`, in
[apps/studio/api/src/control/announce.ts](../apps/studio/api/src/control/announce.ts)). Audited operations do so
already. The controller reads the site again, tells the agents it concerns to ask for their configuration, and tells
the pages watching. A change to one show reaches only the agents running or standing by for an output that follows
it. Announcements arriving together are made once.

A route that changes the plan without announcing leaves agents up to 5 minutes behind.

## Health follows attendance

An agent that attends is alive, so it reports seldom while nothing changes. When the controller notices an agent
gone it tells the organisation's health object, which ends that agent's opinions as of when it was last heard. A
killed agent shows as stale about 34 seconds later, and fresh again about 31 seconds after it returns.

## The studio

Pages under an organisation follow its controller (`organisations.controller.follow`) and refetch topology, the
plan and status when told, in place of 30 second timers. `organisations.controller.get` reads who holds what and
the latest decision for each, which the overview shows as "Took over from … unheard for 13 s".

## Limits

- A site whose every agent goes at once, with no studio page open, is not noticed until someone looks. A cron
  ticking each controller is the planned backstop, to be added with alerting.
- Two publishers pushing to one channel at once, when only one machine loses the API, has not been tested.
- Measured on local `cf dev` and Boat VMs only. Durable Object duration billing with sockets held open is
  unconfirmed.

## Measuring it

[tools/ha-lab](../tools/ha-lab/README.md) runs a site on Boat VMs, injects faults and times the programme's
recovery at a stand-in platform. Its [log](../tools/ha-lab/LOG.md) has every hypothesis tried and the numbers.

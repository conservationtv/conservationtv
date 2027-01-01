---
description: Put a camera into your organisation, from a site's network or from a browser, and check its picture loads in Controls.
category: guide
layout: steps
checked: 2026-12-06
order: 1
---

# Add your first camera

> A camera reaches the studio in one of two ways: through a [[connector]] on the [[network]] it's on, or straight from a
> browser that goes live. Either way it ends up under **Cameras**, ready to operate from **Controls**.

## Pick how the camera reaches the studio

::::choose
:::option[A camera at a site]
Good for a camera that stays put: a nest box, a waterhole, a feeder.

- ! The site needs a computer that stays on, to run the connector.

[Put a connector on the site](#connector-on-site)
:::

:::option[A phone or a laptop]
Good for trying things out, or for a camera that moves with you.

- ! The browser has to stay open, with the screen on, while it's live.

[Go live from a browser](#from-a-browser)
:::
::::

### A connector on the site {#connector-on-site}

- Add the site under **Networks** first: the connector and its cameras belong to it.
- Then add a connector on that network, and run it on a computer at the site.
- ! A connector only reaches cameras on its own network.

### From a browser {#from-a-browser}

- Open the organisation's overview and choose **Go live**.
- Going live from a browser makes a [[stream]] for you.

## Add the camera

The camera keeps the stream it came with, so it's only added once.

1. Open **Cameras** and add one.
2. Choose how it's reached: an Axis camera by its address, or any camera by its RTSP URL.
   - ! A camera's password is saved but never shown again. Keep it somewhere safe.
3. Give it a name the people operating it will recognise.

## Check it in Controls

- Open **Controls**: the camera is on screen with its controls, and the others are beside it to swap to.
- -> Not loading? See [a camera that won't load](fix/camera-not-loading).

:::checklist

- The site is added under Networks, with a connector on it.
- The camera is added under Cameras.
- Its picture loads in Controls.
  :::

:::sources

- [The studio's routes](https://github.com/conservationtv/conservationtv/blob/main/apps/studio/web/src/routes.ts)
  :::

:::else
You want several cameras in one picture: that's a [[show]].
:::

:::next
Once the picture loads, [send it somewhere](glossary#output) with an output.
:::

import type { FC } from 'react';
import { motion, type Transition } from 'motion/react';

import type { Route } from './+types/about';
import backgroundImage from '@/assets/about/background.webp';
import backgroundNightImage from '@/assets/about/background-night.webp';
import cloudsImage from '@/assets/about/clouds.webp';
import { AnimatedButterfly } from '@/components/about/butterfly';
import { Fireflies } from '@/components/about/fireflies';
import { Frame } from '@/components/about/frame';
import { NightStars } from '@/components/about/night-stars';
import { Reflection } from '@/components/about/reflection';
import '@/components/about/about-hero.css';

declare module 'react' {
  interface CSSProperties {
    /** The cloud image, painted on the clouds' own layer so dark mode can filter it alone; see about-hero.css. */
    '--about-hero-clouds-image'?: string;
    /** The landscape by day, and by night for the dark theme; see about-hero.css. */
    '--about-hero-landscape-day'?: string;
    '--about-hero-landscape-night'?: string;
  }
}

/** The heading and the paragraph rise in with the same quick ease-out the sign-in screens use. */
const textEntrance: Transition = { duration: 0.6, ease: [0.22, 1, 0.36, 1] };

/** Seconds between the heading rising in and the paragraph after it. */
const TEXT_STAGGER_SECONDS = 0.12;

export const meta: Route.MetaFunction = () => [
  { title: 'About · conservation.tv' },
  {
    name: 'description',
    content:
      "We're a collaborative network of organizations, communities, and individuals who believe 24/7 live cameras and streaming are powerful conservation tools."
  }
];

/**
 * The illustration's layers start loading with the page, so the scene comes in whole. The landscape and the reflection
 * aren't among them: each has a day and a night version, and which one shows depends on the theme.
 */
export const links: Route.LinksFunction = () => [{ rel: 'preload', as: 'image', href: cloudsImage }];

/**
 * The about page: a dawn landscape watched through camera viewfinders, with clouds drifting over the sky, the sky
 * rippling in the lake and butterflies in one of the frames. In the dark theme it turns to night: a night sky with
 * stars and faint clouds, night versions of the landscape and reflection, and fireflies around the animals. The text
 * is in the theme's foreground colour.
 */
const AboutRoute: FC = () => {
  return (
    <div className="relative mx-auto max-w-400 text-foreground min-[100rem]:pt-(--site-header-height)">
      {/* The site's header (site-layout.tsx) floats over the clouds while the illustration fills the window: a blurred
          wash behind it, fading out by its bottom edge, above the heading, lifts its menus off the sky as the haze does
          the main text. Once the illustration is framed, the header sits above the frame instead, and the wash isn't
          needed. */}
      <div
        aria-hidden
        className="pointer-events-none absolute inset-x-0 top-0 z-20 h-(--site-header-height) bg-linear-to-b from-white/60 to-transparent mask-b-from-50% backdrop-blur-md min-[100rem]:hidden dark:from-[#151412]/60"
      />

      <div className="overflow-clip min-[100rem]:rounded-t-3xl">
        <div className="about-hero-sky relative">
          {/* At night, stars come out in the sky, behind the clouds. */}
          <NightStars className="pointer-events-none absolute inset-0 z-0 hidden size-full dark:block" />

          <div
            style={{ '--about-hero-clouds-image': `url(${cloudsImage})` }}
            className="about-hero-clouds z-0 flex w-full flex-col pt-24 pb-15 min-[100rem]:pt-16"
          >
            <div className="relative z-10 mb-[min(10vw,160px)] flex flex-col items-center gap-4 px-6">
              {/* A haze behind the words, lifting them off the sky: light by day, and the night sky's colour at night. */}
              <div className="pointer-events-none absolute top-1/2 left-1/2 h-44 w-[min(92vw,700px)] -translate-x-1/2 -translate-y-1/2 rounded-full bg-white/60 blur-3xl dark:bg-[#151412]/60" />
              <motion.h1
                initial={{ opacity: 0, y: 12 }}
                animate={{ opacity: 1, y: 0 }}
                transition={textEntrance}
                className="relative z-10 w-full max-w-xl text-center text-3xl font-semibold text-balance sm:text-5xl"
              >
                Next generation conservation
              </motion.h1>
              <motion.p
                initial={{ opacity: 0, y: 12 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ ...textEntrance, delay: TEXT_STAGGER_SECONDS }}
                className="relative z-10 max-w-2xl text-center leading-tight text-balance"
              >
                We're a collaborative network of organizations, communities, and individuals who believe 24/7 live
                cameras and streaming are powerful conservation tools.
              </motion.p>
            </div>
          </div>

          {/* The landscape rises over the bottom of the sky; the reflection shows through the lake, behind it. */}
          <div className="pointer-events-none relative z-10 -mt-[min(10vw,160px)] select-none">
            {/* A background rather than an img, so the browser only fetches the version for the theme that's showing. */}
            <div
              className="about-hero-landscape relative z-20 w-full"
              style={{
                '--about-hero-landscape-day': `url(${backgroundImage})`,
                '--about-hero-landscape-night': `url(${backgroundNightImage})`
              }}
            />
            <Reflection className="absolute top-[26%] left-1/2 z-10 h-[25%] w-[70%] -translate-x-1/2" />

            <div className="absolute inset-0 z-20">
              <Frame position={{ x: 0.07, y: 0.28 }} size={{ percentage: { width: 0.14, height: 0.3 } }} corner={0} />
              <Frame position={{ x: 0.77, y: 0.18 }} size={{ percentage: { width: 0.12, height: 0.25 } }} corner={0} />
              <Frame position={{ x: 0.43, y: 0.36 }} size={{ percentage: { width: 0.085, height: 0.18 } }} corner={0}>
                <div className="relative left-12">
                  <AnimatedButterfly fill="#d24d34" duration={8} />
                </div>
                <AnimatedButterfly fill="orange" duration={15} reverse />
              </Frame>
            </div>

            {/* At night, fireflies around the animals; their light is baked into the night landscape at the same spots. */}
            <Fireflies className="absolute inset-0 z-30 hidden dark:block" />
          </div>
        </div>
      </div>
    </div>
  );
};

export default AboutRoute;

import type { FC } from 'react';

import { seeded } from '@/components/about/seeded';

interface Star {
  x: number;
  y: number;
  radius: number;
  opacity: number;
}

const STAR_COUNT = 140;
const STAR_FIELD_DEPTH = 50;

const STARS: Star[] = (() => {
  const random = seeded(20261014);
  return Array.from({ length: STAR_COUNT }, () => {
    const y = STAR_FIELD_DEPTH * random() ** 1.6;
    const bright = random() < 0.08;
    const fade = 1 - y / (STAR_FIELD_DEPTH * 1.1);
    return {
      x: random() * 100,
      y,
      radius: bright ? 1.2 + random() * 0.5 : 0.5 + random() * 0.6,
      opacity: (bright ? 0.9 : 0.3 + random() * 0.45) * fade
    };
  });
})();

export interface NightStarsProps {
  className?: string;
}

export const NightStars: FC<NightStarsProps> = ({ className }) => (
  <svg aria-hidden className={className}>
    {STARS.map((star, index) => (
      <circle key={index} cx={`${star.x}%`} cy={`${star.y}%`} r={star.radius} fill="white" opacity={star.opacity} />
    ))}
  </svg>
);

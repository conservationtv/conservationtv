import { useState } from 'react';

export function useSwitch(key: string, initial: boolean): [boolean, () => void] {
  const stored = localStorage.getItem(`review:${key}`);
  const [on, setOn] = useState(stored === null ? initial : stored === 'true');
  const flip = () => {
    localStorage.setItem(`review:${key}`, String(!on));
    setOn(!on);
  };
  return [on, flip];
}

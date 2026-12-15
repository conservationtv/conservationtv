import type { ReactNode } from 'react';

// The options a `Segmented` (segmented.tsx) offers. They are made here from typed values, so the control itself needn't
// be generic.

export interface Option<T extends string | number> {
  value: T;
  label: ReactNode;
}

/** One option as the control draws it: its key, and what picking it does. */
export interface Choice {
  key: string;
  label: ReactNode;
  chosen: boolean;
  pick: () => void;
}

/** `options` as choices: the one whose value is `value` chosen, and picking one hands its value to `onChange`. */
export const choices = <T extends string | number>(
  options: Option<T>[],
  value: T | null,
  onChange: (value: T) => void
): Choice[] =>
  options.map(option => ({
    key: String(option.value),
    label: option.label,
    chosen: value !== null && String(option.value) === String(value),
    pick: () => onChange(option.value)
  }));

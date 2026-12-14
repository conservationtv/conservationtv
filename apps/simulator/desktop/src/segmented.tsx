import type { ReactNode } from 'react';
import { ToggleGroup, ToggleGroupItem } from '@conservationtv/ui/components/toggle-group';

export interface Option<T extends string | number> {
  value: T;
  label: ReactNode;
}

interface SegmentedProps<T extends string | number> {
  label: string;
  options: Option<T>[];
  value: T | null;
  onChange: (value: T) => void;
  disabled?: boolean;
}

/** One of a few options, side by side: a toggle group that always keeps one chosen. */
export const Segmented = <T extends string | number>({
  label,
  options,
  value,
  onChange,
  disabled
}: SegmentedProps<T>) => (
  <ToggleGroup
    aria-label={label}
    variant="outline"
    size="sm"
    spacing={0}
    disabled={disabled}
    value={value === null ? [] : [String(value)]}
    onValueChange={(values: string[]) => {
      const picked = options.find(option => String(option.value) === values[0]);
      if (picked !== undefined) onChange(picked.value);
    }}
  >
    {options.map(option => (
      <ToggleGroupItem key={String(option.value)} value={String(option.value)}>
        {option.label}
      </ToggleGroupItem>
    ))}
  </ToggleGroup>
);

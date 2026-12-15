import type { FC } from 'react';
import { ToggleGroup, ToggleGroupItem } from '@conservationtv/ui/components/toggle-group';
import type { Choice } from './choices.ts';

// One of a few options, side by side; its choices are made from typed values by `choices` (choices.ts).

interface SegmentedProps {
  label: string;
  choices: Choice[];
  disabled?: boolean;
}

/** A toggle group that always keeps one chosen. */
export const Segmented: FC<SegmentedProps> = ({ label, choices, disabled }) => (
  <ToggleGroup
    aria-label={label}
    variant="outline"
    size="sm"
    spacing={0}
    disabled={disabled}
    value={choices.filter(choice => choice.chosen).map(choice => choice.key)}
    onValueChange={(values: string[]) => choices.find(choice => choice.key === values[0])?.pick()}
  >
    {choices.map(choice => (
      <ToggleGroupItem key={choice.key} value={choice.key}>
        {choice.label}
      </ToggleGroupItem>
    ))}
  </ToggleGroup>
);

import { useState, type FC } from 'react';
import { SpeakerHighIcon, SpeakerLowIcon, SpeakerSlashIcon } from '@phosphor-icons/react';
import { Button } from '@conservationtv/ui/components/button';
import { Popover, PopoverContent, PopoverTrigger } from '@conservationtv/ui/components/popover';
import { Slider } from '@conservationtv/ui/components/slider';
import { Switch } from '@conservationtv/ui/components/switch';

import { FormError } from '@/components/common/form-error';

/** The quietest and loudest a level can be set to, as the API takes it. */
const MIN_DB = -60;
const MAX_DB = 12;

/** A level and whether it is muted, and what a change to either sends. */
export interface Sound {
  volumeDb: number;
  muted: boolean;
}

export interface SoundControlProps extends Sound {
  label: string;
  /** Sets the level or the mute; only what changed is given. */
  onSoundChange: (change: Partial<Sound>) => void;
  error?: Error | null;
}

export const SoundControl: FC<SoundControlProps> = ({ label, volumeDb, muted, onSoundChange, error = null }) => {
  const [moving, setMoving] = useState<number | null>(null);
  const level = moving ?? volumeDb;
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={`Sound of ${label}: ${describeSound({ volumeDb, muted })}`}
            className={muted ? 'text-muted-foreground' : undefined}
          />
        }
      >
        <SpeakerIcon volumeDb={volumeDb} muted={muted} />
      </PopoverTrigger>
      <PopoverContent align="end" className="w-64 gap-3">
        <div className="flex items-center justify-between gap-2">
          <span className="min-w-0 truncate font-medium">{label}</span>
          <span className="text-muted-foreground tabular-nums">{formatLevel(level)}</span>
        </div>
        <Slider
          aria-label={`Level of ${label}`}
          min={MIN_DB}
          max={MAX_DB}
          step={1}
          value={level}
          onValueChange={value => setMoving(firstOf(value))}
          onValueCommitted={value => {
            setMoving(null);
            onSoundChange({ volumeDb: firstOf(value) });
          }}
        />
        <label className="flex items-center justify-between gap-2">
          <span>Muted</span>
          <Switch size="sm" checked={muted} onCheckedChange={checked => onSoundChange({ muted: checked })} />
        </label>
        <FormError error={error} />
      </PopoverContent>
    </Popover>
  );
};

function firstOf(value: number | readonly number[]): number {
  return [value].flat()[0] ?? 0;
}

function formatLevel(volumeDb: number): string {
  if (volumeDb === 0) return '0 dB';
  return `${volumeDb > 0 ? '+' : '−'}${String(Math.abs(volumeDb))} dB`;
}

function describeSound({ volumeDb, muted }: Sound): string {
  return muted ? 'muted' : formatLevel(volumeDb);
}

const SpeakerIcon: FC<Sound> = ({ volumeDb, muted }) => {
  if (muted) return <SpeakerSlashIcon />;
  if (volumeDb < 0) return <SpeakerLowIcon />;
  return <SpeakerHighIcon />;
};

import { useState, type FC } from 'react';
import { useQuery } from '@tanstack/react-query';
import { XIcon } from '@phosphor-icons/react';
import { Button } from '@conservationtv/ui/components/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@conservationtv/ui/components/dialog';
import { Input } from '@conservationtv/ui/components/input';
import { invoke } from '@tauri-apps/api/core';
import { useCommand } from './commands.ts';
import { Disclosure } from './disclosure.tsx';
import { QUALITIES, QUALITY_HINTS, qualityLabel } from './quality.ts';
import { choices } from './choices.ts';
import { Segmented } from './segmented.tsx';
import type { CameraView, Quality, RenderStats, StreamProfile } from './view.ts';

// A camera's video: its output size and rate, and the stream profiles clients can name (`?streamprofile=NAME`).
// Profiles are edited as the camera keeps them: a name and a parameter string in its URL syntax.

/** The output's size, rate and render threads, as numbers. */
interface Output {
  width: number;
  height: number;
  fps: number;
  threads: number;
}

/** The output as typed: its numbers, or why one of them isn't a whole number. */
type TypedOutput = OutputRead | OutputRefused;

interface OutputRead {
  ok: true;
  output: Output;
}

interface OutputRefused {
  ok: false;
  reason: string;
}

/** The output the default profiles are made for while what is typed isn't one. */
const FALLBACK_OUTPUT = { width: 1280, height: 720, fps: 30 };

const WHOLE_NUMBER = /^\d+$/;

/** A field's text, and what it is called in saying it is wrong. */
interface TypedField {
  text: string;
  name: string;
}

/** Reads the output from the fields' texts, or says which (the first, in the order shown) isn't a whole number. */
const readOutput = (width: string, height: string, fps: string, threads: string): TypedOutput => {
  const fields: TypedField[] = [
    { text: width, name: 'Width' },
    { text: height, name: 'Height' },
    { text: fps, name: 'Frame rate' },
    { text: threads, name: 'Render threads' }
  ];
  const wrong = fields.find(field => !WHOLE_NUMBER.test(field.text.trim()));
  if (wrong !== undefined) return { ok: false, reason: `${wrong.name} needs a whole number` };
  const [w, h, f, t] = fields.map(field => Number(field.text.trim()));
  return { ok: true, output: { width: w, height: h, fps: f, threads: t } };
};

interface VideoEditorProps {
  camera: CameraView;
  /** The rendering quality the camera follows unless it has its own. */
  global: Quality;
  onClose: () => void;
}

export const VideoEditor: FC<VideoEditorProps> = ({ camera, global, onClose }) => {
  const { video } = camera;
  const [width, setWidth] = useState(String(video.width));
  const [height, setHeight] = useState(String(video.height));
  const [fps, setFps] = useState(String(video.fps));
  const [threads, setThreads] = useState(String(video.threads));
  const [profiles, setProfiles] = useState<StreamProfile[]>(video.profiles);
  const [quality, setQuality] = useState<Quality | null>(video.quality);
  // What the renderer is doing, asked for twice a second while the editor is open.
  const stats = useQuery({
    queryKey: ['render-stats', camera.id] as const,
    queryFn: () => invoke<RenderStats | null>('render_stats', { id: camera.id }),
    refetchInterval: 500,
    gcTime: 0
  });
  /** Why what is typed can't be saved; a save the app refuses says so itself. */
  const [invalid, setInvalid] = useState<string | null>(null);
  const save = useCommand('save_video', { inline: true });
  const defaults = useCommand('default_profiles');
  const error = invalid ?? (save.isError ? save.error.message : null);
  const [advanced, setAdvanced] = useState(false);

  const reset = () => {
    const typed = readOutput(width, height, fps, threads);
    const { width: w, height: h, fps: f } = typed.ok ? typed.output : FALLBACK_OUTPUT;
    defaults.mutate({ width: w, height: h, fps: f }, { onSuccess: setProfiles });
  };

  const submit = () => {
    const typed = readOutput(width, height, fps, threads);
    if (!typed.ok) {
      setInvalid(typed.reason);
      setAdvanced(true);
      return;
    }
    setInvalid(null);
    save.mutate({ id: camera.id, video: { ...typed.output, quality, profiles } }, { onSuccess: onClose });
  };

  const edit = (index: number, change: Partial<StreamProfile>) =>
    setProfiles(profiles.map((profile, i) => (i === index ? { ...profile, ...change } : profile)));

  return (
    <Dialog open onOpenChange={open => !open && onClose()}>
      <DialogContent className="flex max-h-[85vh] flex-col sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Video for {camera.title}</DialogTitle>
        </DialogHeader>
        <div className="flex min-h-0 flex-col gap-4 overflow-y-auto">
          <section className="flex flex-col gap-2">
            <p className="text-xs text-muted-foreground">
              The size and rate snapshots, MJPEG and a plain RTSP URL get. Changing it restarts the camera.
            </p>
            <div className="flex gap-3">
              <NumberField label="Width" unit="px" value={width} onChange={setWidth} />
              <NumberField label="Height" unit="px" value={height} onChange={setHeight} />
              <NumberField label="Frame rate" unit="fps" value={fps} onChange={setFps} />
            </div>
          </section>
          <Disclosure
            title="Advanced"
            summary={`${qualityLabel(quality ?? global)} quality · ${threads} render threads · ${profiles.length} stream profile${profiles.length === 1 ? '' : 's'}`}
            open={advanced}
            onOpenChange={setAdvanced}
            className="border-t border-border pt-1"
          >
            <div className="flex flex-col gap-5 pt-2 pb-1">
              <section className="flex flex-col gap-2">
                <h3 className="text-sm font-medium">Rendering</h3>
                <p className="text-xs text-muted-foreground">
                  2 threads keeps many cameras on one machine; a moving 1280×720 camera holds about 30 fps on 2, and
                  needs 5–6 for 60.
                </p>
                <NumberField label="Render threads" value={threads} onChange={setThreads} />
                <div className="flex flex-col gap-1 pt-1">
                  <span className="text-xs text-muted-foreground">Quality</span>
                  <Segmented
                    label="Rendering quality"
                    choices={choices<Quality | 'global'>(
                      [{ value: 'global', label: `Global (${qualityLabel(global)})` }, ...QUALITIES],
                      quality ?? 'global',
                      next => setQuality(next === 'global' ? null : next)
                    )}
                  />
                  <p className="text-xs text-muted-foreground">
                    {QUALITY_HINTS[quality ?? global]} Changing it restarts the camera.
                  </p>
                </div>
                <p className="text-xs tabular-nums select-text">
                  {stats.data == null
                    ? 'What the renderer is doing appears here while the camera runs.'
                    : `${stats.data.renderer} · ${qualityLabel(stats.data.quality)} · ${stats.data.width}×${stats.data.height} · ${stats.data.frameMs.toFixed(1)} of ${stats.data.budgetMs.toFixed(1)} ms a frame · ${stats.data.detailWidth} px forward face`}
                </p>
              </section>
              <section className="flex flex-col gap-2">
                <h3 className="text-sm font-medium">Stream profiles</h3>
                <p className="text-xs text-muted-foreground">
                  Clients name one with ?streamprofile=NAME. Parameters use the camera&apos;s URL syntax: resolution,
                  fps, videokeyframeinterval, videomaxbitrate (kbit/s) and compression; what a profile leaves out comes
                  from the output.
                </p>
                {profiles.map((profile, index) => (
                  <div key={index} className="flex items-center gap-2">
                    <Input
                      aria-label="Profile name"
                      className="w-28"
                      value={profile.name}
                      onChange={event => edit(index, { name: event.target.value })}
                    />
                    <Input
                      aria-label="Parameters"
                      className="flex-1 font-mono"
                      value={profile.parameters}
                      onChange={event => edit(index, { parameters: event.target.value })}
                    />
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label="Remove profile"
                      onClick={() => setProfiles(profiles.filter((_, i) => i !== index))}
                    >
                      <XIcon />
                    </Button>
                  </div>
                ))}
                <div className="flex gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() =>
                      setProfiles([
                        ...profiles,
                        { name: '', description: '', parameters: 'videocodec=h264&resolution=1280x720&fps=30' }
                      ])
                    }
                  >
                    Add profile
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    title="stream (the output), hq and lq, for the size and rate above"
                    onClick={reset}
                  >
                    Reset to defaults
                  </Button>
                </div>
              </section>
            </div>
          </Disclosure>
        </div>
        {error !== null && <p className="text-xs text-destructive">{error}</p>}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button loading={save.isPending} onClick={submit}>
            Save
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};

interface NumberProps {
  label: string;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  unit?: string;
}

export const NumberField: FC<NumberProps> = ({ label, value, onChange, disabled, unit }) => (
  <label className="flex flex-col gap-1">
    <span className="text-xs text-muted-foreground">{label}</span>
    <span className="flex items-center gap-1.5">
      <Input
        className="w-22"
        inputMode="decimal"
        value={value}
        disabled={disabled}
        onChange={event => onChange(event.target.value)}
      />
      {unit !== undefined && <span className="text-xs text-muted-foreground/70">{unit}</span>}
    </span>
  </label>
);

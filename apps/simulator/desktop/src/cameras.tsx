import { useEffect, useState, type FC, type ReactNode } from 'react';
import { XIcon } from '@phosphor-icons/react';
import { CopyButton } from '@conservationtv/ui/common/copy-button';
import { Button } from '@conservationtv/ui/components/button';
import { Switch } from '@conservationtv/ui/components/switch';
import { cn } from '@conservationtv/ui/lib/utils';
import { CameraEditor } from './camera-editor.tsx';
import { useChooseAudio, useRun } from './commands.ts';
import { Disclosure } from './disclosure.tsx';
import { choices, type Option } from './choices.ts';
import { Segmented } from './segmented.tsx';
import { VideoEditor } from './video-editor.tsx';
import type { CameraView, IrCutFilter, Quality, Status } from './view.ts';

// A camera's card: its picture, status, light and address, and under Advanced everything else that can be changed.

/** The light levels offered: full daylight, dusk (still day, dimmer), night (below the switch to night mode) and dark. */
const LIGHTS = [
  { value: 1, label: 'Day' },
  { value: 0.3, label: 'Dusk' },
  { value: 0.1, label: 'Night' },
  { value: 0.02, label: 'Dark' }
];

const FILTERS: Option<IrCutFilter>[] = [
  { value: 'auto', label: 'Auto' },
  { value: 'on', label: 'On' },
  { value: 'off', label: 'Off' }
];

/** How often a running camera's picture is fetched again. */
const PICTURE_MS = 2_000;

interface CameraCardProps {
  camera: CameraView;
  /** The rendering quality the camera follows unless it has its own. */
  quality: Quality;
  /** Opens the scan the camera was made in, at the camera, to move it. */
  onMove?: () => void;
}

/** The editor open over the card, if any. */
type Editing = 'model' | 'video' | null;

export const CameraCard: FC<CameraCardProps> = ({ camera, quality, onMove }) => {
  const [editing, setEditing] = useState<Editing>(null);
  const [advanced, setAdvanced] = useState(false);
  return (
    <section className="overflow-hidden rounded-xl border border-border bg-card">
      {/* What a camera is for: its picture, whether it runs, the light on its scene, and where to reach it. */}
      <div className="flex gap-4 p-3">
        <Picture camera={camera} />
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <CardHeading camera={camera} onMove={onMove} />
          <LightLine camera={camera} />
          <Reach camera={camera} />
        </div>
      </div>
      <Disclosure
        title="Advanced"
        summary="Camera model, video, audio, night vision and the other URLs"
        open={advanced}
        onOpenChange={setAdvanced}
        className="border-t border-border bg-muted/40 px-3"
      >
        <div className="grid gap-x-10 gap-y-4 pt-1 pb-3 min-[960px]:grid-cols-2">
          <SetupGroup camera={camera} onEdit={setEditing} />
          <NightGroup camera={camera} />
          {camera.status !== 'failed' && <OtherUrls camera={camera} />}
          <p
            className="truncate text-xs text-muted-foreground/70 select-text min-[960px]:col-span-2"
            title={camera.folder}
          >
            Kept in {camera.folder}
          </p>
        </div>
      </Disclosure>
      {editing === 'model' && <CameraEditor camera={camera} onClose={() => setEditing(null)} />}
      {editing === 'video' && <VideoEditor camera={camera} global={quality} onClose={() => setEditing(null)} />}
    </section>
  );
};

interface CameraProps {
  camera: CameraView;
}

interface CardHeadingProps {
  camera: CameraView;
  onMove?: () => void;
}

/** The camera's title and what it is, its status, its switch, and moving or removing it. */
const CardHeading: FC<CardHeadingProps> = ({ camera, onMove }) => {
  const run = useRun();
  const { id } = camera;
  const off = camera.status === 'disabled';
  const about = [camera.model.name, camera.video.output, camera.scan === null ? null : `in ${camera.scan.name}`]
    .filter(part => part !== null)
    .join(' · ');
  return (
    <div className="flex items-start gap-2.5">
      <div className="flex min-w-0 flex-1 flex-col">
        <h2 className="truncate text-sm font-medium">{camera.title}</h2>
        <p className="truncate text-xs text-muted-foreground">{about}</p>
      </div>
      <StatusLabel status={camera.status} />
      <Switch
        size="sm"
        aria-label="Camera on"
        title={
          off
            ? 'Start this camera again, with its settings as they were left'
            : 'Stop this camera and keep it here, with its settings and ports'
        }
        checked={!off}
        onCheckedChange={enabled => run('set_camera_enabled', { id, enabled })}
      />
      {onMove !== undefined && (
        <Button variant="outline" size="sm" title="Open the scan at this camera, to move or re-aim it" onClick={onMove}>
          Move…
        </Button>
      )}
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label="Remove"
        title="Stop and remove this camera"
        onClick={() => run('remove_camera', { id })}
      >
        <XIcon />
      </Button>
    </div>
  );
};

/** The light on the camera's scene, and the mode it puts the camera in. */
const LightLine: FC<CameraProps> = ({ camera }) => {
  const run = useRun();
  const { id, daynight } = camera;
  return (
    <Line label="Light">
      <Segmented
        label="Scene light"
        choices={choices(LIGHTS, LIGHTS.find(light => light.value === daynight.light)?.value ?? null, light =>
          run('set_light', { id, light })
        )}
      />
      <span className={cn('truncate text-xs', daynight.day ? 'text-muted-foreground' : 'font-medium text-primary')}>
        {daynight.mode}
      </span>
    </Line>
  );
};

/** Where to reach the camera, or why it isn't running. */
const Reach: FC<CameraProps> = ({ camera }) =>
  camera.status === 'failed' ? (
    <p className="text-xs text-destructive select-text">{camera.error}</p>
  ) : (
    // An off camera keeps its ports, so its addresses still say where it will be.
    <div className={cn('flex flex-col', camera.status === 'disabled' && 'opacity-50')}>
      <Url
        label="Address"
        title="The host and port to add it by, as an Axis camera"
        url={new URL(camera.urls.snapshot).host}
      />
      <Url label="RTSP" url={camera.urls.rtsp} />
    </div>
  );

interface SetupGroupProps {
  camera: CameraView;
  onEdit: (editing: Editing) => void;
}

/** The camera's model, video and audio, each with its editor or picker. */
const SetupGroup: FC<SetupGroupProps> = ({ camera, onEdit }) => {
  const run = useRun();
  const chooseAudio = useChooseAudio();
  const { id } = camera;
  return (
    <Group title="Setup">
      <Line label="Camera">
        <Value>{camera.model.name}</Value>
        <Faint>{camera.model.about}</Faint>
        <Action title="Lens, speeds, limits and home" onClick={() => onEdit('model')}>
          Edit…
        </Action>
      </Line>
      <Line label="Video">
        <Value>{camera.video.output}</Value>
        <Faint>{camera.video.about}</Faint>
        <Action
          title="Output size and rate, and the stream profiles clients can ask for"
          onClick={() => onEdit('video')}
        >
          Edit…
        </Action>
      </Line>
      <Line label="Audio">
        {camera.audio === null ? (
          <Faint>None</Faint>
        ) : (
          <>
            <Value>{camera.audio}</Value>
            <Faint>AAC, looped · RTSP</Faint>
          </>
        )}
        <Action
          title="An AAC file (.aac) to loop as the RTSP stream's audio track (restarts the camera)"
          onClick={() => chooseAudio.mutate(id)}
        >
          {camera.audio === null ? 'Choose…' : 'Change…'}
        </Action>
        {camera.audio !== null && (
          <Action title="Stream video only (restarts the camera)" onClick={() => run('set_audio', { id, audio: null })}>
            Remove
          </Action>
        )}
      </Line>
    </Group>
  );
};

/** The IR cut filter, the IR light and the blur's highlight boost. */
const NightGroup: FC<CameraProps> = ({ camera }) => {
  const run = useRun();
  const { id, daynight } = camera;
  return (
    <Group title="Night vision and blur">
      <Line label="IR cut" title="The IR cut filter: on is day mode, off is night mode, auto follows the light">
        <Segmented
          label="IR cut filter"
          choices={choices(FILTERS, daynight.irCutFilter, filter => run('set_ir_cut_filter', { id, filter }))}
        />
        <Faint>Auto follows the light</Faint>
      </Line>
      <Line label="IR light" title="The camera's own infrared lamp, which lights a night-mode picture">
        <Switch
          size="sm"
          aria-label="IR light"
          checked={daynight.irLight}
          onCheckedChange={on => run('set_ir_light', { id, on })}
        />
        <Faint>{daynight.irLight ? 'Lights the scene in night mode' : 'Off: night mode stays dark'}</Faint>
      </Line>
      <Line
        label="Highlights"
        title="Brighten near-white light inside the blur so it opens into bright discs, as a lens does. Suits rendered scenes; real photographs have more near-white and can wash out, so turn it off for those."
      >
        <Switch
          size="sm"
          aria-label="Highlight boost"
          checked={camera.highlights}
          onCheckedChange={on => run('set_highlights', { id, on })}
        />
        <Faint>
          {camera.highlights
            ? 'Near-white areas open into bright discs in the blur'
            : "Off: blur keeps the photo's own brightness"}
        </Faint>
      </Line>
    </Group>
  );
};

/** The URLs a running camera answers on besides its address and RTSP, and what discovery announces. */
const OtherUrls: FC<CameraProps> = ({ camera }) => (
  <Group title="Other URLs" className="min-[960px]:col-span-2">
    <Url label="MJPEG" url={camera.urls.mjpeg} />
    <Url label="Snapshot" url={camera.urls.snapshot} />
    <Url label="PTZ" url={camera.urls.ptz} />
    {camera.discovery !== null && (
      <Line label="Discovery">
        <Value>{camera.discovery}</Value>
        <Faint>Bonjour · UPnP · WS-Discovery</Faint>
      </Line>
    )}
  </Group>
);

/**
 * The camera's own picture, from its snapshot URL, fetched again every couple of seconds while it runs. Only while it
 * runs: a stopped camera shows no stale view.
 */
const Picture: FC<CameraProps> = ({ camera }) => {
  const [tick, setTick] = useState(0);
  const [shown, setShown] = useState<string | null>(null);
  const running = camera.status === 'running';
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setTick(t => t + 1), PICTURE_MS);
    return () => clearInterval(timer);
  }, [running]);
  // Each picture is fetched beside the one showing and swapped in once it has loaded, so the card doesn't flicker.
  const next = `${camera.snapshot}?t=${tick}`;
  return (
    <div className="relative flex h-27 w-48 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-muted">
      {running ? (
        <>
          {shown !== null && <img alt="" src={shown} className="absolute inset-0 size-full object-cover" />}
          <img
            key={next}
            alt=""
            src={next}
            className="absolute inset-0 size-full object-cover opacity-0"
            onLoad={() => setShown(next)}
          />
          {shown === null && <span className="text-xs text-muted-foreground">Loading…</span>}
        </>
      ) : (
        <span className="text-xs text-muted-foreground">{PLACEHOLDER[camera.status]}</span>
      )}
    </div>
  );
};

/** What stands in for the picture of a camera that has none. */
const PLACEHOLDER = {
  disabled: 'Off',
  loading: 'Loading…',
  running: 'Loading…',
  failed: 'Not running'
} satisfies Record<Status, string>;

/** How a status is shown: its word, and the colours of it and its dot. */
interface StatusStyle {
  label: string;
  className: string;
}

const STATUS = {
  disabled: { label: 'Off', className: 'text-muted-foreground [&>span]:bg-muted-foreground/40' },
  loading: { label: 'Loading', className: 'text-muted-foreground [&>span]:bg-muted-foreground' },
  running: { label: 'Running', className: 'text-emerald-600 dark:text-emerald-400 [&>span]:bg-current' },
  failed: { label: 'Failed', className: 'text-destructive [&>span]:bg-current' }
} satisfies Record<Status, StatusStyle>;

interface StatusLabelProps {
  status: Status;
}

const StatusLabel: FC<StatusLabelProps> = ({ status }) => (
  <p className={cn('inline-flex items-center gap-1.5 text-xs font-medium', STATUS[status].className)}>
    <span aria-hidden className="size-1.75 rounded-full" />
    {STATUS[status].label}
  </p>
);

interface LineProps {
  label: string;
  title?: string;
  children: ReactNode;
}

/** A labelled line of the card. */
const Line: FC<LineProps> = ({ label, title, children }) => (
  <div className="flex min-h-7 items-center gap-2" title={title}>
    <span className="w-16 shrink-0 text-xs text-muted-foreground">{label}</span>
    {children}
  </div>
);

interface TextProps {
  children: ReactNode;
}

const Value: FC<TextProps> = ({ children }) => (
  <span className="min-w-0 truncate text-xs font-medium select-text">{children}</span>
);

const Faint: FC<TextProps> = ({ children }) => (
  <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground/70">{children}</span>
);

interface ActionProps {
  title: string;
  onClick?: () => void;
  children: ReactNode;
}

const Action: FC<ActionProps> = ({ title, onClick, children }) => (
  <Button variant="ghost" size="sm" title={title} onClick={onClick}>
    {children}
  </Button>
);

interface UrlProps {
  label: string;
  url: string;
  title?: string;
}

const Url: FC<UrlProps> = ({ label, url, title }) => (
  <div className="flex h-6 items-center gap-2" title={title}>
    <span className="w-16 shrink-0 text-xs text-muted-foreground">{label}</span>
    <code className="min-w-0 flex-1 truncate font-mono text-xs select-text">{url}</code>
    <CopyButton value={url} label={`Copy the ${label === 'Address' ? 'address' : `${label} URL`}`} />
  </div>
);

/** A titled group of lines under Advanced. */
interface GroupProps {
  title: string;
  className?: string;
  children: ReactNode;
}

const Group: FC<GroupProps> = ({ title, className, children }) => (
  <div className={cn('flex min-w-0 flex-col', className)}>
    <h3 className="pb-0.5 text-[0.6875rem] font-medium tracking-wide text-muted-foreground/70 uppercase">{title}</h3>
    {children}
  </div>
);

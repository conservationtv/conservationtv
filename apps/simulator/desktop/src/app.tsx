import { useEffect, useState, type FC, type ReactNode } from 'react';
import { XIcon } from '@phosphor-icons/react';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { BrandMark } from '@conservationtv/ui/brand/brand-mark';
import { Button } from '@conservationtv/ui/components/button';
import { Switch } from '@conservationtv/ui/components/switch';
import { cn } from '@conservationtv/ui/lib/utils';
import { CameraCard } from './cameras.tsx';
import { useCommand, useFailure, useImportFolder, useImportScan, useRun } from './commands.ts';
import { QUALITIES, QUALITY_HINTS } from './quality.ts';
import { ScanEditor } from './scan-editor.tsx';
import { ScanRow } from './scans.tsx';
import { choices } from './choices.ts';
import { Segmented } from './segmented.tsx';
import { useView, type Quality, type View } from './view.ts';

// The window: a toolbar with the imports, then a card per camera and a row per kept scan; or, while a scan is open,
// the scan editor. The whole window takes dropped folders and scans.

export const App: FC = () => {
  const view = useView();
  const dropping = useDrop();
  // The camera to start on when a scan is opened to move one of its cameras.
  const [moving, setMoving] = useState<number | null>(null);
  const run = useRun();
  const openScan = (dir: string, camera: number | null) => {
    setMoving(camera);
    run('open_scan', { dir });
  };
  return (
    <div className="flex h-dvh flex-col bg-background text-foreground select-none">
      <Toolbar view={view} />
      <WindowNotice view={view} />
      <main
        className={cn(
          'flex min-h-0 flex-1 flex-col outline-2 -outline-offset-2 outline-transparent',
          dropping && 'outline-ring'
        )}
      >
        {view !== null && <Content view={view} moving={moving} dropping={dropping} openScan={openScan} />}
      </main>
    </div>
  );
};

interface WindowNoticeProps {
  view: View | null;
}

/** A command that failed with nowhere of its own to say so is told here, until dismissed, ahead of the app's notice. */
const WindowNotice: FC<WindowNoticeProps> = ({ view }) => {
  const run = useRun();
  const failure = useFailure();
  const [dismissed, setDismissed] = useState(0);
  if (failure !== null && failure.at > dismissed) {
    return <Notice text={failure.text} onDismiss={() => setDismissed(failure.at)} />;
  }
  const notice = view?.notice ?? null;
  return notice === null ? null : <Notice text={notice} onDismiss={() => run('dismiss_notice')} />;
};

interface ContentProps {
  view: View;
  moving: number | null;
  dropping: boolean;
  openScan: (dir: string, camera: number | null) => void;
}

/** The open scan's editor; else the cameras and scans, or what to drop when there are none. */
const Content: FC<ContentProps> = ({ view, moving, dropping, openScan }) => {
  if (view.scan !== null) return <ScanEditor key={view.scan.dir} view={view} session={view.scan} moving={moving} />;
  if (view.cameras.length === 0 && view.scans.length === 0) return <Empty dropping={dropping} />;
  return <List view={view} openScan={openScan} />;
};

/** Whether files are being dragged over the window; dropped ones are imported. */
const useDrop = (): boolean => {
  const [over, setOver] = useState(false);
  const { mutate: importPaths } = useCommand('import_paths');
  useEffect(() => {
    const unlisten = getCurrentWebview().onDragDropEvent(event => {
      const { payload } = event;
      if (payload.type === 'enter' || payload.type === 'over') setOver(true);
      else if (payload.type === 'leave') setOver(false);
      else {
        setOver(false);
        importPaths({ paths: payload.paths });
      }
    });
    return () => void unlisten.then(stop => stop());
  }, [importPaths]);
  return over;
};

interface ToolbarProps {
  view: View | null;
}

/** The title and what's running, sharing, and the imports. */
const Toolbar: FC<ToolbarProps> = ({ view }) => {
  const cameras = view?.cameras ?? [];
  const running = cameras.filter(camera => camera.status === 'running').length;
  const off = cameras.filter(camera => camera.status === 'disabled').length;
  let summary =
    cameras.length === 0
      ? 'No cameras yet'
      : `${running} of ${cameras.length} camera${cameras.length === 1 ? '' : 's'} running`;
  if (off > 0) summary += ` · ${off} off`;
  if (view?.share) summary += ` · shared on ${view.address}`;
  const run = useRun();
  const importFolder = useImportFolder();
  const importScan = useImportScan();
  return (
    <header className="flex h-14 shrink-0 items-center gap-3 border-b border-border px-5">
      <div className="flex min-w-0 flex-1 items-center gap-2.5">
        <BrandMark className="h-5" />
        <div className="flex min-w-0 flex-col">
          <p className="text-sm font-semibold">Camera Simulator</p>
          <p className="truncate text-xs text-muted-foreground">{summary}</p>
        </div>
      </div>
      <label
        className="flex items-center gap-2 text-xs text-muted-foreground"
        title="Listen on every network interface and announce each camera the way Axis cameras do: Bonjour, UPnP and ONVIF WS-Discovery"
      >
        Share on the network
        <Switch
          checked={view?.share ?? false}
          disabled={view === null}
          onCheckedChange={share => run('set_share', { share })}
        />
      </label>
      <Button
        variant="outline"
        title="A Gaussian splat (.ply or .spz) of a real place, to put cameras in"
        onClick={() => importScan.mutate()}
      >
        Import scan…
      </Button>
      <Button onClick={() => importFolder.mutate()}>Import folder…</Button>
    </header>
  );
};

interface NoticeProps {
  text: string;
  onDismiss: () => void;
}

const Notice: FC<NoticeProps> = ({ text, onDismiss }) => (
  <div className="flex items-center gap-2 border-b border-border bg-amber-500/10 px-5 py-2 text-xs text-amber-700 dark:text-amber-300">
    <p className="flex-1 select-text [overflow-wrap:anywhere]">{text}</p>
    <Button variant="ghost" size="icon-sm" aria-label="Dismiss" onClick={onDismiss}>
      <XIcon />
    </Button>
  </div>
);

interface EmptyProps {
  dropping: boolean;
}

const Empty: FC<EmptyProps> = ({ dropping }) => {
  const importFolder = useImportFolder();
  const importScan = useImportScan();
  return (
    <div className="flex flex-1 p-5">
      <div
        className={cn(
          'flex flex-1 flex-col items-center justify-center gap-2.5 rounded-xl border-[1.5px] border-dashed border-border text-center',
          dropping && 'border-ring bg-interaction-hover'
        )}
      >
        <p className="text-sm font-medium">Drop a scene folder or a scan here</p>
        <p className="max-w-96 text-xs text-muted-foreground">
          A folder with a scene.json (or a folder of them) becomes a camera with its own RTSP and HTTP ports. A scan of
          a real place (a .ply or .spz Gaussian splat) opens so you can put cameras in it.
        </p>
        <div className="mt-2 flex gap-2">
          <Button variant="outline" onClick={() => importFolder.mutate()}>
            Import folder…
          </Button>
          <Button variant="outline" onClick={() => importScan.mutate()}>
            Import scan…
          </Button>
        </div>
      </div>
    </div>
  );
};

interface ListProps {
  view: View;
  openScan: (dir: string, camera: number | null) => void;
}

const List: FC<ListProps> = ({ view, openScan }) => (
  <div className="min-h-0 flex-1 overflow-y-auto">
    <div className="mx-auto flex max-w-5xl flex-col gap-5 p-5">
      {view.scans.length > 0 && (
        <Part title="Scans" about="Real places to put cameras in">
          {view.scans.map(scan => (
            <ScanRow key={scan.dir} scan={scan} onOpen={() => openScan(scan.dir, null)} />
          ))}
        </Part>
      )}
      {view.cameras.length > 0 && (
        <Part
          aside={<GlobalQuality quality={view.quality} />}
          title="Cameras"
          about={view.share ? `Reachable on the network at ${view.address}` : 'Reachable on this computer only'}
        >
          {view.cameras.map(camera => {
            const { scan } = camera;
            return (
              <CameraCard
                quality={view.quality}
                key={camera.id}
                camera={camera}
                onMove={scan === null ? undefined : () => openScan(scan.dir, camera.id)}
              />
            );
          })}
        </Part>
      )}
    </div>
  </div>
);

interface GlobalQualityProps {
  quality: Quality;
}

/** The rendering quality every camera follows unless its video says otherwise. Changing it restarts those cameras. */
const GlobalQuality: FC<GlobalQualityProps> = ({ quality }) => {
  const run = useRun();
  return (
    <label
      className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground"
      title={`${QUALITY_HINTS[quality]} A camera can be given its own under its video. Changing this restarts the cameras that follow it.`}
    >
      Rendering quality
      <Segmented
        label="Rendering quality"
        choices={choices(QUALITIES, quality, next => run('set_quality', { quality: next }))}
      />
    </label>
  );
};

interface PartProps {
  title: string;
  about: string;
  /** A control for the whole part, at the end of its heading. */
  aside?: ReactNode;
  children: ReactNode;
}

/** A titled part of the list. */
const Part: FC<PartProps> = ({ title, about, aside, children }) => (
  <section className="flex flex-col gap-2">
    <div className="flex min-h-6 items-center gap-2 px-1">
      <h2 className="text-xs font-semibold">{title}</h2>
      <p className="min-w-0 flex-1 truncate text-xs text-muted-foreground/70">{about}</p>
      {aside}
    </div>
    {children}
  </section>
);

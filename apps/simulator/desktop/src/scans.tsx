import { useState, type FC } from 'react';
import { CubeFocusIcon, XIcon } from '@phosphor-icons/react';
import { Button } from '@conservationtv/ui/components/button';
import { useRun } from './commands.ts';
import type { ScanView } from './view.ts';

// A kept scan's row, above the cameras in the main list: it opens to place cameras in, or is deleted with them.

interface ScanRowProps {
  scan: ScanView;
  onOpen: () => void;
}

/** How many cameras a scan has, as a count of them: `3 cameras`. */
const countCameras = (cameras: number): string => `${cameras} camera${cameras === 1 ? '' : 's'}`;

// A scan asks before it is deleted: Delete and Keep take the place of its buttons until one is pressed. What it says
// of its cameras, there and in its line, depends on whether it has any yet.
export const ScanRow: FC<ScanRowProps> = ({ scan, onOpen }) => {
  const [removing, setRemoving] = useState(false);
  const run = useRun();
  const { cameras } = scan;
  const about = cameras === 0 ? 'No cameras yet' : countCameras(cameras);
  return (
    <div className="flex items-center gap-2.5 rounded-xl border border-border bg-card px-3 py-2">
      <CubeFocusIcon className="size-4 shrink-0 text-muted-foreground" />
      <p className="min-w-0 truncate text-sm font-medium">{scan.name}</p>
      <p className="min-w-0 flex-1 truncate text-xs text-muted-foreground/70">{about}</p>
      {removing ? (
        <>
          <p className="text-xs font-medium text-destructive">
            {cameras === 0 ? 'Delete this scan?' : `Delete this scan and its ${countCameras(cameras)}?`}
          </p>
          <Button variant="destructive" size="sm" onClick={() => run('remove_scan', { dir: scan.dir })}>
            Delete
          </Button>
          <Button variant="ghost" size="sm" onClick={() => setRemoving(false)}>
            Keep
          </Button>
        </>
      ) : (
        <>
          <Button
            variant="outline"
            size="sm"
            title="Fly through the scan and choose where a camera goes"
            onClick={onOpen}
          >
            {cameras === 0 ? 'Place a camera…' : 'Add a camera…'}
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Delete scan"
            title="Delete this scan and the cameras made in it"
            onClick={() => setRemoving(true)}
          >
            <XIcon />
          </Button>
        </>
      )}
    </div>
  );
};

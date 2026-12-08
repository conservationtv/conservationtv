import type { FC } from 'react';
import type { Video } from '@moq/watch';
import {
  ContextMenuItem,
  ContextMenuRadioGroup,
  ContextMenuRadioItem,
  ContextMenuShortcut
} from '@conservationtv/ui/components/context-menu';
import { useMoqPlayback, useSignalValue } from '@/components/streams/moq-playback-context';

// Which of a broadcast's pictures its player plays, chosen in a context menu: automatic, the one closest to the size
// it is drawn at, or one of its catalog's renditions by name, largest first. For a `MoqPlayer` within the same
// `MoqPlayback`; placed by the page in a `ContextMenuContent` around the player.

/** The radio value for following the drawn size: never a catalog name, which a track's name always is. */
const AUTOMATIC = '';

/** The renditions a player can play, by name. */
type Renditions = ReturnType<Video.Source['out']['available']['peek']>;

/** The renditions while the player has none, or there is no player. */
const NONE: Renditions = {};

/** The pictures the player can play, automatic first: the one playing is marked, and the one chosen checked. */
export const MoqRenditionChoice: FC = () => {
  const playback = useMoqPlayback();
  const source = playback?.player.video.source;
  const available = useSignalValue(source?.out.available, NONE);
  const playing = useSignalValue(source?.out.track, undefined);
  const chosen = useSignalValue(playback?.chosen, undefined);
  // Until the player runs and has its catalog, there is nothing to choose; then automatic (marked with what it plays
  // now) and each rendition, the chosen one checked.
  const renditions = Object.entries(available).sort(largestFirst);
  if (playback === undefined || renditions.length === 0) {
    return <ContextMenuItem disabled>No pictures yet</ContextMenuItem>;
  }
  const choose = (value: string) => {
    playback.chosen.set(value === AUTOMATIC ? undefined : value);
  };
  return (
    <ContextMenuRadioGroup value={chosen ?? AUTOMATIC} onValueChange={choose}>
      <ContextMenuRadioItem value={AUTOMATIC}>
        Automatic
        {chosen === undefined && playing !== undefined && (
          <ContextMenuShortcut>{shortName(playing)}</ContextMenuShortcut>
        )}
      </ContextMenuRadioItem>
      {renditions.map(([name, config]) => (
        <ContextMenuRadioItem key={name} value={name}>
          {shortName(name)}
          <ContextMenuShortcut>{detailOf(config.codedWidth, config.codedHeight, config.bitrate)}</ContextMenuShortcut>
        </ContextMenuRadioItem>
      ))}
    </ContextMenuRadioGroup>
  );
};

type Rendition = [string, Renditions[string]];

/** Larger pictures first, and between two of a size the higher bitrate; a size or bitrate not listed counts as none. */
function largestFirst([, a]: Rendition, [, b]: Rendition): number {
  const height = (b.codedHeight ?? 0) - (a.codedHeight ?? 0);
  return height === 0 ? (b.bitrate ?? 0) - (a.bitrate ?? 0) : height;
}

/** A track's name without its kind: `720p` for `video/720p`. */
function shortName(track: string): string {
  return track.slice(track.lastIndexOf('/') + 1);
}

/** A rendition's size and bitrate, as far as its catalog entry gives them: `1280×720 · 3 Mb/s`. */
function detailOf(width: number | undefined, height: number | undefined, bitrate: number | undefined): string {
  const parts: string[] = [];
  if (width !== undefined && height !== undefined) parts.push(`${width}×${height}`);
  if (bitrate !== undefined) parts.push(`${Number((bitrate / 1_000_000).toFixed(1))} Mb/s`);
  return parts.join(' · ');
}

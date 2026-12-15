import { useRef, type ComponentProps, type FC, type ReactNode } from 'react';
import { useSuspenseQuery } from '@tanstack/react-query';
import { layoutOf } from '@conservationtv/shows';
import { DotsThreeIcon, FrameCornersIcon, ProhibitIcon, UploadSimpleIcon } from '@phosphor-icons/react';

import { Button } from '@conservationtv/ui/components/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from '@conservationtv/ui/components/dropdown-menu';
import { cn } from '@conservationtv/ui/lib/utils';

import { FormError } from '@/components/common/form-error';
import { FrameScopeContext, pictureData, useFrameScope } from '@/components/shows/frames/frame-scope';
import { LayoutCell, LayoutGrid } from '@/components/shows/layout-grid';
import { useOrganisationId } from '@/hooks/use-organisation';
import { showFramesQueryOptions, showQueryOptions, useSetShowFrame, type ShowFrame } from '@/queries/shows';

// A show's frames (packages/shows/src/frames.ts): what the grid draws over its cameras, under their names, for each
// layout of two to six slots, of the show's orientation. Every member sees them; administrators choose each layout's:
// its default, none, or a picture of the show's own. A portrait layout has no default frame yet, so its default is
// none. Each layout is a card the page builds from these parts.

export interface ShowFramesProps extends Omit<ComponentProps<'div'>, 'children'> {
  showId: string;
  /** Each layout's card, from the parts below. */
  children: (frame: ShowFrame) => ReactNode;
}

/** The show's frames, a card for each layout, fewest slots first. */
export const ShowFrames: FC<ShowFramesProps> = ({ showId, className, children, ...props }) => {
  const organisationId = useOrganisationId();
  const { data: frames } = useSuspenseQuery(showFramesQueryOptions(organisationId, showId));
  return (
    <div className={cn('grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5', className)} {...props}>
      {frames.map(frame => (
        <FrameScopeProvider key={frame.slots} showId={showId} frame={frame}>
          {children(frame)}
        </FrameScopeProvider>
      ))}
    </div>
  );
};

interface FrameScopeProviderProps {
  showId: string;
  frame: ShowFrame;
  children: ReactNode;
}

/**
 * One layout's scope: its frame, and its own choice of another, with the file picker a picture is chosen from. The
 * picker is here rather than in a menu, which is gone by the time a file is picked.
 */
const FrameScopeProvider: FC<FrameScopeProviderProps> = ({ showId, frame, children }) => {
  const organisationId = useOrganisationId();
  const choose = useSetShowFrame(organisationId, showId);
  const picker = useRef<HTMLInputElement>(null);
  const upload = async (file: File | undefined) => {
    if (file === undefined) return;
    const data = await pictureData(file);
    choose.mutate({ slots: frame.slots, body: { frame: 'custom', data } });
  };
  const pick = () => picker.current?.click();
  return (
    <FrameScopeContext value={{ showId, frame, choose, pick }}>
      {children}
      <input
        ref={picker}
        type="file"
        accept="image/png"
        hidden
        onChange={event => {
          const [file] = event.currentTarget.files ?? [];
          event.currentTarget.value = '';
          void upload(file);
        }}
      />
    </FrameScopeContext>
  );
};

/** A layout's card, of the parts placed in it. */
export const ShowFrameCard: FC<ComponentProps<'div'>> = ({ className, ...props }) => {
  return <div className={cn('flex min-w-0 flex-col gap-2', className)} {...props} />;
};

/** The layout drawn with its frame over it: its slots, as the cameras would be, and the picture on top. */
export const ShowFramePreview: FC<ComponentProps<'div'>> = ({ className, ...props }) => {
  const { showId, frame, choose } = useFrameScope();
  const organisationId = useOrganisationId();
  const orientationQuery = useSuspenseQuery({
    ...showQueryOptions(organisationId, showId),
    select: show => show.orientation
  });
  const orientation = orientationQuery.data;
  return (
    <div
      className={cn(
        'relative overflow-hidden rounded-md border border-border bg-black',
        choose.isPending && 'opacity-60',
        className
      )}
      {...props}
    >
      <LayoutGrid aria-hidden orientation={orientation} className="gap-px">
        {layoutOf(orientation, frame.slots).map(rect => (
          <LayoutCell key={rect.join()} rect={rect} className="bg-muted/40" />
        ))}
      </LayoutGrid>
      {frame.url === null ? null : (
        <img
          src={frame.url}
          alt=""
          draggable={false}
          className="pointer-events-none absolute inset-0 size-full object-fill"
        />
      )}
    </div>
  );
};

/** What the layout is, and what it is drawn with. */
export const ShowFrameTitle: FC<ComponentProps<'div'>> = ({ className, ...props }) => {
  const { frame } = useFrameScope();
  return (
    <div className={cn('flex min-w-0 flex-col', className)} {...props}>
      <span className="truncate text-custom-13">{frame.slots} cameras</span>
      <span className="truncate text-custom-12 text-muted-foreground">{frameName(frame)}</span>
    </div>
  );
};

/** What each kind of frame is called. */
const FRAME_NAMES = {
  default: 'Default frame',
  none: 'No frame',
  custom: 'Own picture'
} satisfies Record<ShowFrame['frame'], string>;

/** What a layout's frame is called: a default with no picture (a portrait layout's, for now) is no frame. */
function frameName(frame: ShowFrame): string {
  return frame.frame === 'default' && frame.url === null ? 'No frame (default)' : FRAME_NAMES[frame.frame];
}

export interface ShowFrameMenuProps {
  children: ReactNode;
}

/** The layout's menu, of the items placed in it. */
export const ShowFrameMenu: FC<ShowFrameMenuProps> = ({ children }) => {
  const { frame } = useFrameScope();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={<Button variant="ghost" size="icon-sm" aria-label={`Frame for ${String(frame.slots)} cameras`} />}
      >
        <DotsThreeIcon />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-48">
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  );
};

/**
 * Chooses the layout's frame, from its menu: its default, none, or a PNG picked from this computer, of the show's
 * orientation (16:9 from 1280×720 to 3840×2160, or 9:16 from 720×1280 to 2160×3840), transparent wherever the cameras
 * should show. Administrators only, as the API decides, and it refuses a picture of the other orientation, saying why.
 */
export const ShowFrameChoiceItems: FC = () => {
  const { frame, choose, pick } = useFrameScope();
  const { slots } = frame;
  return (
    <>
      <DropdownMenuItem
        disabled={frame.frame === 'default'}
        onClick={() => choose.mutate({ slots, body: { frame: 'default' } })}
      >
        <FrameCornersIcon />
        Default frame
      </DropdownMenuItem>
      <DropdownMenuItem
        disabled={frame.frame === 'none'}
        onClick={() => choose.mutate({ slots, body: { frame: 'none' } })}
      >
        <ProhibitIcon />
        No frame
      </DropdownMenuItem>
      <DropdownMenuItem onClick={pick}>
        <UploadSimpleIcon />
        Upload a picture…
      </DropdownMenuItem>
    </>
  );
};

/** Why the layout's last choice failed, if it did. */
export const ShowFrameError: FC = () => {
  const { choose } = useFrameScope();
  return <FormError error={choose.error} />;
};

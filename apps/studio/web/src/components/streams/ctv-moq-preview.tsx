import { Suspense, type FC, type ReactNode } from 'react';
import { useSuspenseQuery } from '@tanstack/react-query';

import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuGroup,
  ContextMenuLabel,
  ContextMenuTrigger
} from '@conservationtv/ui/components/context-menu';
import { MoqPlayback } from '@/components/streams/moq-playback';
import { MoqPlayer } from '@/components/streams/moq-player';
import { MoqRenditionChoice } from '@/components/streams/moq-rendition-choice';
import { useOrganisationId } from '@/hooks/use-organisation';
import { streamMoqReadQueryOptions } from '@/queries/streams';

// A temporary live preview of a stream, played over MoQ from whichever of its deliveries the API chooses for a browser
// (`organisations.streams.connect`), as a show's sources read one: conservation.tv, a relay of the organisation's own,
// or any other gateway a browser reaches and plays. Muted, and playing whether or not it's on screen.

export interface CTVMoQPreviewProps {
  /** The stream's ID. */
  stream: string;
}

/** The stream, live; a note in its place, in the API's words, when nothing a browser can play delivers it. */
export const CTVMoQPreview: FC<CTVMoQPreviewProps> = ({ stream }) => {
  return (
    <Suspense fallback={<div className="aspect-video w-full rounded-lg bg-muted" />}>
      <PreviewConnection streamId={stream} />
    </Suspense>
  );
};

interface PreviewConnectionProps {
  streamId: string;
}

/** Asks where to watch the stream, and plays it there. */
const PreviewConnection: FC<PreviewConnectionProps> = ({ streamId }) => {
  const organisationId = useOrganisationId();
  const readQuery = useSuspenseQuery(streamMoqReadQueryOptions(organisationId, streamId));
  const read = readQuery.data;
  if ('failure' in read) return <PreviewNote>No preview: {read.failure}</PreviewNote>;
  // Right-click to choose which of its pictures plays, over the one closest to the size it is drawn at.
  return (
    <MoqPlayback>
      <ContextMenu>
        <ContextMenuTrigger>
          <MoqPlayer
            url={read.url}
            tokens={read.tokens}
            onExpired={() => void readQuery.refetch()}
            fallbacks={read.fallbacks}
            broadcast={read.broadcast}
            className="aspect-video w-full rounded-lg bg-muted"
          />
        </ContextMenuTrigger>
        <ContextMenuContent>
          <ContextMenuGroup>
            <ContextMenuLabel>Picture</ContextMenuLabel>
            <MoqRenditionChoice />
          </ContextMenuGroup>
        </ContextMenuContent>
      </ContextMenu>
    </MoqPlayback>
  );
};

interface PreviewNoteProps {
  children: ReactNode;
}

const PreviewNote: FC<PreviewNoteProps> = ({ children }) => {
  return (
    <div className="flex aspect-video w-full items-center justify-center rounded-lg bg-muted px-6 text-center text-custom-13 text-muted-foreground">
      {children}
    </div>
  );
};

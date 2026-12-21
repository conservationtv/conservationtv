import { Suspense, type FC } from 'react';
import { useSuspenseQuery } from '@tanstack/react-query';

import { MoqPlayer } from '@/components/streams/moq-player';
import { useOrganisationId } from '@/hooks/use-organisation';
import { previewMoqReadQueryOptions } from '@/queries/outputs';

// An output's programme, live, played over MoQ from its preview at a gateway that serves MoQ (conservation.tv or a
// Cloudflare MoQ relay), as a stream's preview plays (src/components/streams/ctv-moq-preview.tsx). Muted.

export interface OutputPreviewPlayerProps {
  outputId: string;
  /** The output's preview to play: one at a MoQ gateway. */
  previewId: string;
}

/** The programme, live; a note in its place, in the API's words, when it can't be read. */
export const OutputPreviewPlayer: FC<OutputPreviewPlayerProps> = props => {
  return (
    <Suspense fallback={<div className="aspect-video w-full rounded-lg bg-muted" />}>
      <PreviewConnection {...props} />
    </Suspense>
  );
};

/** Asks where to watch the preview, and plays it there. */
const PreviewConnection: FC<OutputPreviewPlayerProps> = ({ outputId, previewId }) => {
  const organisationId = useOrganisationId();
  const readQuery = useSuspenseQuery(previewMoqReadQueryOptions(organisationId, outputId, previewId));
  const read = readQuery.data;
  if ('failure' in read) {
    return (
      <div className="flex aspect-video w-full items-center justify-center rounded-lg bg-muted px-6 text-center text-custom-13 text-muted-foreground">
        No preview: {read.failure}
      </div>
    );
  }
  return (
    <MoqPlayer
      url={read.url}
      tokens={read.tokens}
      onExpired={() => void readQuery.refetch()}
      fallbacks={read.fallbacks}
      broadcast={read.broadcast}
      className="aspect-video w-full rounded-lg bg-muted"
    />
  );
};

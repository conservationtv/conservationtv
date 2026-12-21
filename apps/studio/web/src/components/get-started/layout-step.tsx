import { Suspense, type FC } from 'react';
import { useSuspenseQueries } from '@tanstack/react-query';
import { ArrowRightIcon } from '@phosphor-icons/react';
import { Button } from '@conservationtv/ui/components/button';

import { Permitted } from '@/components/app/organisation';
import {
  ShowFrameCard,
  ShowFrameChoiceItems,
  ShowFrameError,
  ShowFrameMenu,
  ShowFramePreview,
  ShowFrames,
  ShowFrameTitle
} from '@/components/shows/frames/show-frames';
import { ShowControls, ShowControlsSection, ShowDesk } from '@/components/shows/show-controls';
import { ShowLayoutMap, ShowLayoutPicker } from '@/components/shows/show-layout';
import { ShowLineup } from '@/components/shows/show-lineup';
import { LineupPicked, ShowLineupDrag } from '@/components/shows/show-lineup-drag';
import { ShowReadRefresh, ShowStack, ShowStackStage, StageStatus } from '@/components/shows/show-stage';
import { NeedHelp, StepActions, StepIntro } from '@/components/get-started/get-started-parts';
import { useOrganisationId } from '@/hooks/use-organisation';
import { outputListQueryOptions } from '@/queries/outputs';
import { showListQueryOptions } from '@/queries/shows';

export interface LayoutStepProps {
  onContinue: () => void;
}

/**
 * The fourth step: how the show places the cameras, and the frame drawn over them. It is the show an output follows,
 * Main for a new organisation, composed with the show page's own parts; without one, there is nothing to lay out yet,
 * and publishing makes it.
 */
export const LayoutStep: FC<LayoutStepProps> = ({ onContinue }) => {
  const organisationId = useOrganisationId();
  const [{ data: outputs }, { data: shows }] = useSuspenseQueries({
    queries: [outputListQueryOptions(organisationId), showListQueryOptions(organisationId)]
  });
  const followed = outputs.find(output => output.control === 'show' && output.showId)?.showId;
  const show = shows.find(candidate => candidate.id === followed) ?? shows[0];
  return (
    <div className="flex flex-col gap-6">
      <StepIntro title="Layout and branding">
        <p>
          The show is what goes out: your cameras, laid out side by side or one at a time, with a frame drawn over them.
          Pick a layout and put your cameras in it. You can change it whenever you like, from the show’s page.
        </p>
      </StepIntro>
      {show ? (
        <>
          <ShowDesk>
            <ShowStack key={show.id} showId={show.id}>
              <div className="flex flex-col gap-2">
                <ShowStackStage />
                <StageStatus showId={show.id} />
              </div>
              <ShowReadRefresh showId={show.id} />
            </ShowStack>
            <ShowLineupDrag showId={show.id}>
              <ShowControls>
                <ShowControlsSection>
                  <ShowLayoutPicker showId={show.id} />
                  <div className="relative">
                    <ShowLayoutMap showId={show.id} />
                    <LineupPicked className="absolute inset-x-0 -bottom-3.5 z-10 mx-auto w-fit" />
                  </div>
                </ShowControlsSection>
                <ShowControlsSection>
                  <ShowLineup showId={show.id} />
                </ShowControlsSection>
              </ShowControls>
            </ShowLineupDrag>
          </ShowDesk>
          <section className="flex flex-col gap-3">
            <h3 className="text-custom-14 font-medium text-foreground">Frames</h3>
            <p className="max-w-prose text-custom-12 text-custom-text-secondary">
              What’s drawn over the cameras for each layout: the default frame, none, or your own picture, a 16:9 PNG
              that is transparent wherever the cameras show.
            </p>
            <Suspense fallback={null}>
              <ShowFrames showId={show.id}>
                {() => (
                  <ShowFrameCard>
                    <ShowFramePreview />
                    <div className="flex items-start justify-between gap-2">
                      <ShowFrameTitle />
                      <Permitted to={['showFrames.create', 'showFrames.edit', 'showFrames.remove']}>
                        <ShowFrameMenu>
                          <ShowFrameChoiceItems />
                        </ShowFrameMenu>
                      </Permitted>
                    </div>
                    <ShowFrameError />
                  </ShowFrameCard>
                )}
              </ShowFrames>
            </Suspense>
          </section>
        </>
      ) : (
        <p className="text-custom-13 text-custom-text-secondary">
          There’s no show yet. Publishing makes one with your cameras in it.
        </p>
      )}
      <NeedHelp />
      <StepActions>
        <Button onClick={onContinue}>
          Continue
          <ArrowRightIcon />
        </Button>
      </StepActions>
    </div>
  );
};

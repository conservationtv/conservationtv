import { Suspense, type FC } from 'react';
import { useSuspenseQuery } from '@tanstack/react-query';
import { BroadcastIcon, ClockIcon, GlobeIcon, MonitorPlayIcon, ScreencastIcon } from '@phosphor-icons/react';
import { Link } from 'react-router';

import { DropdownMenuSeparator } from '@conservationtv/ui/components/dropdown-menu';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@conservationtv/ui/components/empty';
import { Item, ItemContent, ItemGroup, ItemMedia, ItemTitle } from '@conservationtv/ui/components/item';

import type { Route } from './+types/show';
import { Permitted } from '@/components/app/organisation';
import { PinButton } from '@/components/app/pins';
import {
  BackLink,
  Fact,
  FactLabel,
  Facts,
  FactValue,
  Page,
  PageActions,
  PageHeader,
  PageHeading,
  PageTitle,
  Section,
  SectionDescription,
  SectionHeader,
  SectionHeading,
  SectionTitle
} from '@/components/common/page';
import { PageLoading } from '@/components/common/page-loading';
import { QuietBoundary } from '@/components/common/quiet-boundary';
import {
  ShowFrameCard,
  ShowFrameChoiceItems,
  ShowFrameError,
  ShowFrameMenu,
  ShowFramePreview,
  ShowFrames,
  ShowFrameTitle
} from '@/components/shows/frames/show-frames';
import { AddShowLayer, AddShowLayerItem, AddShowLayerMenu } from '@/components/shows/layers/add-show-layer';
import { AddClockLayerDialog } from '@/components/shows/layers/clock';
import {
  NoShowLayers,
  ShowLayerHandle,
  ShowLayerIcon,
  ShowLayerList,
  ShowLayerMenu,
  ShowLayerMoveItems,
  ShowLayerRemoveDialog,
  ShowLayerRemoveItem,
  ShowLayerRow,
  ShowLayerSwitch,
  ShowLayerTitle
} from '@/components/shows/layers/show-layer-list';
import { AddStreamLayerDialog } from '@/components/shows/layers/stream';
import { AddWebLayerDialog } from '@/components/shows/layers/web';
import { ShowControls, ShowControlsSection, ShowDesk, ShowMix } from '@/components/shows/show-controls';
import { DeleteShowDialog, RenameShowDialog } from '@/components/shows/show-dialogs';
import { ShowLayoutMap, ShowLayoutPicker } from '@/components/shows/show-layout';
import { ShowLineup } from '@/components/shows/show-lineup';
import { LineupPicked, ShowLineupDrag } from '@/components/shows/show-lineup-drag';
import { ShowLiveSources } from '@/components/shows/show-live-sources';
import {
  ShowReadRefresh,
  ShowStack,
  ShowStackStage,
  ShowStageFrame,
  StageSound,
  StageStatus
} from '@/components/shows/show-stage';
import { ShowTakeover } from '@/components/shows/show-takeover';
import { StreamReadRefresh } from '@/components/shows/stream-read-refresh';
import { useOrganisationId } from '@/hooks/use-organisation';
import { usePermissionCheck } from '@/hooks/use-permission-check';
import { formatDate } from '@/lib/format';
import { showListQueryOptions, type ListedShow } from '@/queries/shows';

export const meta: Route.MetaFunction = () => [{ title: 'Show · conservation.tv studio' }];

/**
 * One show: what is on screen, on its stage, with its controls beside it (its layers, its sound, and its base's
 * layout, lineup and takeover); its name; and the outputs following it, each opening its own page, where how it goes
 * out is. Everyone reads and operates it; administrators add and remove its layers, and rename and delete it.
 */
const ShowRoute: FC<Route.ComponentProps> = ({ params }) => {
  return (
    <Page className="max-w-6xl gap-6">
      <BackLink to=".." relative="path">
        Shows
      </BackLink>
      <Suspense fallback={<PageLoading />}>
        <ShowView key={params.showId} showId={params.showId} />
      </Suspense>
    </Page>
  );
};

export default ShowRoute;

interface ShowViewProps {
  showId: string;
}

interface ShowLayersControlsProps {
  showId: string;
}

/**
 * The show's layers, over its grid, top first: every member turns them on and off and moves them; those who may add
 * a clock, a web page or a vignette stream from elsewhere, and remove one.
 */
const ShowLayersControls: FC<ShowLayersControlsProps> = ({ showId }) => {
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-custom-13 text-muted-foreground">Layers</span>
        <Permitted to={['showLayers.create']}>
          <AddShowLayer showId={showId}>
            <AddShowLayerMenu>
              <AddShowLayerItem dialog="clock">
                <ClockIcon />
                Clock…
              </AddShowLayerItem>
              <AddShowLayerItem dialog="web">
                <GlobeIcon />
                Web page…
              </AddShowLayerItem>
              <AddShowLayerItem dialog="stream">
                <BroadcastIcon />
                Vignette stream…
              </AddShowLayerItem>
            </AddShowLayerMenu>
            <AddClockLayerDialog dialog="clock" />
            <AddWebLayerDialog dialog="web" />
            <AddStreamLayerDialog dialog="stream" />
          </AddShowLayer>
        </Permitted>
      </div>
      <NoShowLayers showId={showId}>
        <p className="text-custom-12 text-muted-foreground">No layers: the grid is all that is on screen.</p>
      </NoShowLayers>
      <ShowLayerList showId={showId}>
        {() => (
          <ShowLayerRow>
            <ShowLayerHandle />
            <ShowLayerIcon />
            <ShowLayerTitle />
            <ShowLayerSwitch />
            <ShowLayerMenu>
              <ShowLayerMoveItems />
              <Permitted to={['showLayers.remove']}>
                <DropdownMenuSeparator />
                <ShowLayerRemoveItem />
              </Permitted>
            </ShowLayerMenu>
            <Permitted to={['showLayers.remove']}>
              <ShowLayerRemoveDialog />
            </Permitted>
          </ShowLayerRow>
        )}
      </ShowLayerList>
    </div>
  );
};

/** The show, from the organisation's list, read from the cache that the shows page shares. */
const ShowView: FC<ShowViewProps> = ({ showId }) => {
  // Renaming a show is decided by whether one may make shows: there is no permission to change one.
  const canRenameShows = usePermissionCheck('shows.create');
  const canRemoveShows = usePermissionCheck('shows.remove');
  const organisationId = useOrganisationId();
  const { data: show } = useSuspenseQuery({
    ...showListQueryOptions(organisationId),
    select: (shows: ListedShow[]) => shows.find(candidate => candidate.id === showId)
  });
  if (!show) return <ShowNotFound />;
  return (
    <>
      <PageHeader className="items-center">
        <PageHeading>
          <PageTitle className="min-w-0 truncate">{show.name}</PageTitle>
        </PageHeading>
        <PageActions>
          <PinButton label={show.name} kind="show" />
        </PageActions>
      </PageHeader>
      <ShowDesk>
        {/* Another show is other streams, so the stack starts over. */}
        <ShowStack key={show.id} showId={show.id}>
          <div className="flex flex-col gap-2">
            <ShowStageFrame showId={show.id}>
              <ShowStackStage />
              <StageSound className="absolute right-2 bottom-2" />
            </ShowStageFrame>
            <StageStatus showId={show.id} />
          </div>
          <ShowReadRefresh showId={show.id} />
        </ShowStack>
        {/* One show's swapping, shared by its map and its lineup, so a row drags onto a slot and back. */}
        <ShowLineupDrag showId={show.id}>
          <ShowControls>
            <ShowControlsSection>
              <ShowLayersControls showId={show.id} />
              <ShowMix showId={show.id} />
            </ShowControlsSection>
            <ShowControlsSection>
              <ShowLayoutPicker showId={show.id} />
              <div className="relative">
                <ShowLayoutMap showId={show.id} />
                {/* What's picked by a press, over the map's bottom edge so nothing moves to make room. */}
                <LineupPicked className="absolute inset-x-0 -bottom-3.5 z-10 mx-auto w-fit" />
              </div>
            </ShowControlsSection>
            <ShowControlsSection>
              <ShowLineup showId={show.id} />
            </ShowControlsSection>
            <ShowControlsSection>
              {/* What the controls can go without: the live list failing to load leaves the rest running. */}
              <QuietBoundary>
                <Suspense fallback={null}>
                  <ShowLiveSources showId={show.id} />
                  <StreamReadRefresh />
                </Suspense>
              </QuietBoundary>
              <ShowTakeover showId={show.id} />
            </ShowControlsSection>
          </ShowControls>
        </ShowLineupDrag>
      </ShowDesk>
      <ShowFramesSection showId={show.id} />
      <Section>
        <Facts>
          <Fact>
            <FactLabel>Name</FactLabel>
            <FactValue className="flex items-center gap-1">
              <span className="truncate">{show.name}</span>
              {canRenameShows && <RenameShowDialog show={show} />}
            </FactValue>
          </Fact>
          <Fact>
            <FactLabel>Created</FactLabel>
            <FactValue>{formatDate(show.createdAt)}</FactValue>
          </Fact>
        </Facts>
      </Section>
      <ShowOutputs show={show} />
      {canRemoveShows && (
        <Section className="border-t border-border pt-8">
          <SectionHeader>
            <SectionHeading>
              <SectionTitle>Delete this show</SectionTitle>
              <SectionDescription>
                Its composition goes with it. The outputs following it follow nothing until given another show.
              </SectionDescription>
            </SectionHeading>
            <DeleteShowDialog show={show} />
          </SectionHeader>
        </Section>
      )}
    </>
  );
};

interface ShowFramesSectionProps {
  showId: string;
}

/**
 * What the grid draws over its cameras, under their names, for each layout of two to six cameras. Every member sees
 * them; those who may make, change and remove frames choose each: its default, none, or a picture of the show's own.
 */
const ShowFramesSection: FC<ShowFramesSectionProps> = ({ showId }) => {
  return (
    <Section>
      <SectionHeader>
        <SectionHeading>
          <SectionTitle>Frames</SectionTitle>
          <SectionDescription>
            What the grid draws over its cameras for each layout: the default frame, none, or a picture of the show’s
            own, a 16:9 PNG that is transparent wherever the cameras show.
          </SectionDescription>
        </SectionHeading>
      </SectionHeader>
      <Suspense fallback={null}>
        <ShowFrames showId={showId}>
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
    </Section>
  );
};

interface ShowOutputsProps {
  show: ListedShow;
}

/** The outputs following the show, each opening its page; or, with none, where one is made to follow it. */
const ShowOutputs: FC<ShowOutputsProps> = ({ show }) => {
  return (
    <Section>
      <SectionHeader>
        <SectionHeading>
          <SectionTitle>Going out through</SectionTitle>
          <SectionDescription>
            The outputs following the show: each runs OBS on an agent, which the show’s scenes drive, and sends it to
            its channels and previews.
          </SectionDescription>
        </SectionHeading>
      </SectionHeader>
      {show.outputs.length > 0 ? (
        <ItemGroup className="gap-2">
          {show.outputs.map(output => (
            <Item key={output.id} variant="outline" render={<Link to={`../../outputs/${output.id}`} relative="path" />}>
              <ItemMedia variant="icon">
                <ScreencastIcon />
              </ItemMedia>
              <ItemContent className="min-w-0">
                <ItemTitle>{output.name}</ItemTitle>
              </ItemContent>
            </Item>
          ))}
        </ItemGroup>
      ) : (
        <Empty className="border">
          <EmptyHeader>
            <EmptyTitle>No output follows it</EmptyTitle>
            <EmptyDescription>
              Nothing sends it out yet. Have an output follow it from the output’s page, or make a new one under{' '}
              <Link to="../../outputs" relative="path" className="text-foreground underline underline-offset-2">
                Outputs
              </Link>
              .
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      )}
    </Section>
  );
};

/** An ID that names no show of this organisation: deleted, or never one. */
const ShowNotFound: FC = () => {
  return (
    <Empty className="border">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <MonitorPlayIcon />
        </EmptyMedia>
        <EmptyTitle>Show not found</EmptyTitle>
        <EmptyDescription>It may have been deleted, or it belongs to another organisation.</EmptyDescription>
      </EmptyHeader>
    </Empty>
  );
};

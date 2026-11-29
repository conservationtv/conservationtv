import type { CallTreeNode } from '@conservationtv/runner/calls';
import type { RouteGuide, RoutesStage as RoutesStageData } from '@conservationtv/runner/guide';
import { cn } from '@conservationtv/ui/lib/utils';
import { ArrowRightIcon } from '@phosphor-icons/react';
import { Fragment, type FC } from 'react';
import { anchors, jump, useGuide } from '../../guide/reading.ts';
import { CallTreeView } from '../CallTreeView.tsx';
import { FileBlock } from './FileBlock.tsx';
import { Method } from './OperationsStage.tsx';
import { ChangeBadge } from './parts.tsx';

// A page's routes stage: each file that declares routes, with the routes the pull request touched in it drawn above
// its diff. A route is drawn as a request meets it: what it passes through, in order, then its handler and what that
// calls, with anything added or taken away since the merge base marked.

interface RouteProps {
  route: RouteGuide;
}

/** How many calls a handler's tree may hold and still be drawn open: a longer one is opened when wanted. */
const OPEN_CALLS = 10;

/** How many calls a tree holds, itself among them. */
function callCount(node: CallTreeNode): number {
  return 1 + node.children.reduce((sum, child) => sum + callCount(child), 0);
}

/** What a request passes through on its way to the handler, in order, as a row of steps. */
const Steps: FC<RouteProps> = ({ route }) => (
  <ol className="guide-steps" aria-label="What a request passes through">
    {route.steps.map(step => (
      <Fragment key={`${step.label}:${step.status}`}>
        <li
          className={cn('guide-step', `guide-step-${step.status}`)}
          title={step.status === 'same' ? undefined : step.status}
        >
          <code>{step.label}</code>
        </li>
        <ArrowRightIcon className="guide-step-arrow" aria-hidden />
      </Fragment>
    ))}
    <li className="guide-step guide-step-handler">handler</li>
  </ol>
);

/** One route: what it serves, the steps before its handler, and its handler's calls, compared with the merge base. */
const RouteCard: FC<RouteProps> = ({ route }) => {
  const { review, page } = useGuide();
  const operations = page.stages.flatMap(stage => (stage.kind === 'operations' ? stage.operations : []));
  const contract = operations.find(operation => operation.key === route.operation);
  return (
    <div
      id={anchors.route(route.id)}
      className={cn('guide-route', route.change === 'removed' && 'guide-route-removed')}
    >
      <div className="guide-route-head">
        <ChangeBadge change={route.change} />
        <Method method={route.method} />
        <code className="guide-path">{route.path}</code>
        {route.operation ? (
          <span className="guide-card-id">
            {contract ? (
              <button type="button" className="guide-jump" onClick={() => jump(anchors.operation(contract.key))}>
                ↑ {route.operation.replace('@', ' v')}
              </button>
            ) : (
              <code title="Its contract is unchanged">{route.operation.replace('@', ' v')}</code>
            )}
          </span>
        ) : null}
      </div>
      <Steps route={route} />
      {route.tree?.children.length ? (
        <details className="guide-fold guide-route-calls" open={callCount(route.tree) <= OPEN_CALLS}>
          <summary>What its handler calls, against the merge base</summary>
          <CallTreeView review={review} tree={route.tree} />
        </details>
      ) : null}
    </div>
  );
};

interface RoutesStageProps {
  stage: RoutesStageData;
}

export const RoutesStage: FC<RoutesStageProps> = ({ stage }) => (
  <div className="guide-files">
    {stage.files.map(file => {
      const routes = stage.routes.filter(route => route.file === file.path);
      return (
        <section key={file.path} className="guide-group">
          {routes.length ? (
            <div className="guide-routes">
              {routes.map(route => (
                <RouteCard key={route.id} route={route} />
              ))}
            </div>
          ) : null}
          <FileBlock file={file} />
        </section>
      );
    })}
  </div>
);

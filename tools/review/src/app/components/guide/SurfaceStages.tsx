import type {
  DependencyChange,
  ExportGuide,
  ExportsStage as ExportsStageData,
  PackagesStage as PackagesStageData,
  ScreenGuide,
  ScreensStage as ScreensStageData
} from '@conservationtv/runner/guide';
import { useState, type FC } from 'react';
import { guideFileUrl } from '../../api.ts';
import { anchors, jump, noteOn, useGuide } from '../../guide/reading.ts';
import { FileGroups, OperationLink } from './FileBlock.tsx';
import { AgentNote, ChangeBadge, Snippet, UsageList } from './parts.tsx';

// The stages that are about a project's edges rather than its insides: what it installs and reads from its
// environment, the URLs a web app answers, and what a library lets others import.

/** A dependency's version on one side: what package.json says, and what a `catalog:` entry stands for. */
function versionOf(spec: string | null, catalog: string | null): string {
  if (spec === null) return '—';
  return catalog ? `${catalog} (catalog)` : spec;
}

interface DependencyRowProps {
  dependency: DependencyChange;
}

const DependencyRow: FC<DependencyRowProps> = ({ dependency }) => (
  <tr>
    <td>
      <ChangeBadge change={dependency.change} />
    </td>
    <td>
      <code className="font-semibold">{dependency.name}</code>
      {dependency.workspace ? <span className="guide-tag">this workspace</span> : null}
    </td>
    <td className="text-muted-foreground">{dependency.group}</td>
    <td>
      <code>{versionOf(dependency.before, dependency.catalogBefore)}</code>
      <span className="px-1.5 text-muted-foreground">→</span>
      <code>{versionOf(dependency.after, dependency.catalogAfter)}</code>
    </td>
  </tr>
);

interface PackagesStageProps {
  stage: PackagesStageData;
}

/** What the project installs, runs and reads from its environment, each as a table when any of it changed. */
export const PackagesStage: FC<PackagesStageProps> = ({ stage }) => (
  <>
    {stage.dependencies.length ? (
      <table className="guide-ledger">
        <caption>Dependencies</caption>
        <tbody>
          {stage.dependencies.map(dependency => (
            <DependencyRow key={`${dependency.group}:${dependency.name}`} dependency={dependency} />
          ))}
        </tbody>
      </table>
    ) : null}
    {stage.environment.length ? (
      <table className="guide-ledger">
        <caption>Environment</caption>
        <tbody>
          {stage.environment.map(variable => (
            <tr key={`${variable.path}:${variable.name}`}>
              <td>
                <ChangeBadge change={variable.change} />
              </td>
              <td>
                <code className="font-semibold">{variable.name}</code>
                {variable.kind ? <span className="guide-tag">{variable.kind}</span> : null}
              </td>
              <td>
                <button type="button" className="guide-jump" onClick={() => jump(anchors.file(variable.path))}>
                  {variable.path.split('/').at(-1)}:{variable.line}
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    ) : null}
    {stage.scripts.length ? (
      <table className="guide-ledger">
        <caption>Scripts</caption>
        <tbody>
          {stage.scripts.map(script => (
            <tr key={script.name}>
              <td>
                <ChangeBadge change={script.change} />
              </td>
              <td>
                <code className="font-semibold">{script.name}</code>
              </td>
              <td>
                {script.before ? <code className="guide-was">{script.before}</code> : null}
                {script.after ? <code>{script.after}</code> : null}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    ) : null}
    <FileGroups files={stage.files} />
  </>
);

/** How many of a screen's unchanged operations are listed before the rest are asked for. */
const CALLS_SHOWN = 0;

interface ScreenRowProps {
  screen: ScreenGuide;
}

/** A URL and its module, with the operations it reaches: those this pull request changes, then the rest on request. */
/**
 * A screen as it draws at the head, in the one world the guide shoots it in: opened full size in a new tab, with what
 * went wrong on it said beneath. No merge base to compare with: the Screens report does that.
 */
const ScreenShots: FC<ScreenRowProps> = ({ screen }) => {
  const { review } = useGuide();
  if (!screen.shots.length) return null;
  return (
    <div className="guide-shots">
      {screen.shots.map(shot => {
        const url = guideFileUrl(review.pull.headSha, shot.file);
        return (
          <figure key={shot.file} className="guide-shot">
            <a href={url} target="_blank" rel="noreferrer" title="Open full size">
              <img src={url} alt={`${screen.path} in the ${shot.scenario} world`} loading="lazy" />
            </a>
            <figcaption>
              {shot.scenario} world · {shot.theme} · {shot.viewport}
              {shot.issues.map(issue => (
                <span key={issue} className="guide-shot-issue">
                  {issue}
                </span>
              ))}
            </figcaption>
          </figure>
        );
      })}
    </div>
  );
};

const ScreenRow: FC<ScreenRowProps> = ({ screen }) => {
  // Its URL and module, the layouts around it, its shot, then the operations it asks for, changed ones first.
  const [all, setAll] = useState(false);
  const changed = screen.calls.filter(call => call.changed);
  const rest = screen.calls.filter(call => !call.changed);
  const shown = all ? rest : rest.slice(0, CALLS_SHOWN);
  return (
    <li className="guide-screen">
      <div className="guide-screen-head">
        <ChangeBadge change={screen.change} />
        <code className="guide-path">{screen.path}</code>
        <button type="button" className="guide-jump ml-auto" onClick={() => jump(anchors.file(screen.file))}>
          {screen.file.split('/').slice(-2).join('/')} ↓
        </button>
      </div>
      {screen.layouts.length ? (
        <p className="guide-screen-layouts">
          inside{' '}
          {screen.layouts
            .map(layout =>
              layout
                .split('/')
                .at(-1)
                ?.replace(/\.tsx?$/, '')
            )
            .join(' › ')}
        </p>
      ) : null}
      <ScreenShots screen={screen} />
      {screen.calls.length ? (
        <p className="guide-screen-calls">
          <span className="text-muted-foreground">Asks the API for</span>
          {changed.map(call => (
            <OperationLink key={call.operation} call={call} />
          ))}
          {shown.map(call => (
            <OperationLink key={call.operation} call={call} />
          ))}
          {rest.length > shown.length ? (
            <button type="button" className="guide-more" onClick={() => setAll(true)}>
              {changed.length ? 'and ' : ''}
              {rest.length} unchanged
            </button>
          ) : null}
        </p>
      ) : null}
    </li>
  );
};

interface ScreensStageProps {
  stage: ScreensStageData;
}

export const ScreensStage: FC<ScreensStageProps> = ({ stage }) => (
  <>
    {stage.screens.length ? (
      <ul className="guide-screens">
        {stage.screens.map(screen => (
          <ScreenRow key={`${screen.path}:${screen.file}`} screen={screen} />
        ))}
      </ul>
    ) : null}
    <FileGroups files={stage.files} />
  </>
);

interface ExportCardProps {
  exported: ExportGuide;
}

/** Something the package exports: its declaration as written, and where the rest of the workspace uses it. */
const ExportCard: FC<ExportCardProps> = ({ exported }) => {
  const reading = useGuide();
  const more = exported.lines.end - exported.lines.start + 1 - exported.signature.split('\n').length;
  return (
    <article id={anchors.export(exported.name)} className="guide-card">
      <header className="guide-card-head">
        <ChangeBadge change={exported.change} />
        <span className="guide-tag">{exported.kind}</span>
        <code className="guide-path">{exported.name}</code>
        <span className="guide-card-id">
          <button type="button" className="guide-jump" onClick={() => jump(anchors.file(exported.path))}>
            {exported.path.split('/').at(-1)}:{exported.lines.start} ↓
          </button>
          {exported.entry === '.' ? null : <code> from {exported.entry}</code>}
        </span>
      </header>
      <div className="guide-card-body">
        <AgentNote note={noteOn(reading, `export:${exported.name}`)} />
        <div className="guide-signature">
          <Snippet name={exported.path.split('/').at(-1) ?? 'export.ts'} code={`${exported.signature}\n`} />
          {more > 0 ? <p className="guide-signature-more">and {more} more lines, in its file below</p> : null}
        </div>
        {exported.change === 'removed' ? null : (
          <dl className="guide-facts">
            <dt>Used in</dt>
            <dd>
              <UsageList uses={exported.usedBy}>Nothing else in this workspace imports it yet.</UsageList>
            </dd>
          </dl>
        )}
      </div>
    </article>
  );
};

interface ExportsStageProps {
  stage: ExportsStageData;
}

export const ExportsStage: FC<ExportsStageProps> = ({ stage }) => (
  <>
    {stage.exports.map(exported => (
      <ExportCard key={`${exported.entry}:${exported.name}`} exported={exported} />
    ))}
    <FileGroups files={stage.files} />
  </>
);

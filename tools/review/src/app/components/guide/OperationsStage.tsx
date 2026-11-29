import type { GuideFile, OperationGuide, OperationsStage as OperationsStageData } from '@conservationtv/runner/guide';
import type { OperationDoc } from '@conservationtv/runner/operation-docs';
import { GENERATED_SIGNOFF } from '@conservationtv/runner/signoffs';
import { cn } from '@conservationtv/ui/lib/utils';
import { WarningIcon } from '@phosphor-icons/react';
import type { FC } from 'react';
import { answer, cliCall, sdkCall } from '../../guide/example.ts';
import { anchors, jump, noteOn, useGuide } from '../../guide/reading.ts';
import { CheckMark, MarkdownBody } from '../common.tsx';
import { OperationDocsView } from '../OperationDocs.tsx';
import { FileBlock } from './FileBlock.tsx';
import { AgentNote, ChangeBadge, Panel, SnippetDiff, UsageList } from './parts.tsx';

// A page's operations stage: every operation version the pull request adds, changes or retires. Each is shown as a
// client meets it: the SDK call and CLI command that ask for it, what comes back, whether a release has frozen it,
// which route serves it, and every place the workspace's own code calls it. Its full reference and the generated SDK
// and CLI are there to open, not to read through.

const changeWords = { added: 'New', changed: 'Changed', removed: 'Retired' } satisfies Record<
  OperationGuide['change'],
  string
>;

/** What a change means to the clients of an operation version, given whether a release has frozen it. */
function consequence(operation: OperationGuide): string {
  const { change, released, version } = operation;
  if (change === 'added') return `A new version: it can still change until a release freezes it.`;
  if (change === 'removed') {
    return released
      ? `Released in ${released} and no longer served: clients that ask for v${version} are refused.`
      : `Never released, and no longer served.`;
  }
  return released
    ? `Released in ${released} and changed in place: clients built against ${released} already call it as it was.`
    : `Not released yet, so it can change in place: nothing outside this repository depends on v${version}.`;
}

/** Whether a change reaches clients already out there: a released version changed or retired. */
function breaks(operation: OperationGuide): boolean {
  return operation.released !== null && operation.change !== 'added';
}

interface MethodProps {
  method: string;
}

/** An HTTP method, in the colour it has wherever a route or operation is named. */
export const Method: FC<MethodProps> = ({ method }) => (
  <span className={cn('guide-method', `guide-method-${method.toLowerCase()}`)}>{method}</span>
);

interface OperationProps {
  operation: OperationGuide;
}

/** Whether a release has frozen an operation version. */
const Release: FC<OperationProps> = ({ operation }) =>
  operation.released ? (
    <span className={cn('guide-release', breaks(operation) && 'guide-release-broken')}>
      released in {operation.released}
    </span>
  ) : (
    <span className="guide-release">unreleased</span>
  );

interface FailuresProps {
  doc: OperationDoc;
}

/** The statuses a call can fail with, each with what it means. */
const Failures: FC<FailuresProps> = ({ doc }) => {
  const failures = doc.responses.filter(response => !response.status.startsWith('2'));
  if (!failures.length) return null;
  return (
    <ul className="guide-failures">
      {failures.map(failure => (
        <li key={failure.status} title={failure.description}>
          <span className={`status-code status-${failure.status[0]}xx`}>{failure.status}</span>
          {failure.description}
        </li>
      ))}
    </ul>
  );
};

interface CallProps extends OperationProps {
  /** The operation as it is, or as it was for one that is gone. */
  doc: OperationDoc;
}

/**
 * The operation as a client calls it: the SDK call and the CLI command beside each other, then what comes back. For a
 * changed operation each is compared with what it was, so what a caller must now send, and now gets, is what differs.
 */
const Call: FC<CallProps> = ({ operation, doc }) => {
  const before = operation.change === 'changed' ? operation.before : null;
  const [status, body] = answer(doc) ?? ['', null];
  const was = before ? answer(before)?.[1] : null;
  return (
    <div className="guide-call">
      <div className="guide-call-asks">
        <Panel label="SDK">
          <SnippetDiff
            name="call.ts"
            before={before ? sdkCall(operation, before) : sdkCall(operation, doc)}
            code={sdkCall(operation, doc)}
          />
        </Panel>
        <Panel label="CLI">
          <SnippetDiff
            name="call.sh"
            before={before ? cliCall(operation, before) : cliCall(operation, doc)}
            code={cliCall(operation, doc)}
          />
        </Panel>
      </div>
      <Panel
        label={
          <>
            Answers <span className="status-code status-2xx">{status}</span>
          </>
        }
      >
        {body ? (
          <div className="guide-answer">
            <SnippetDiff name="answer.json" before={was ?? body} code={body} />
          </div>
        ) : (
          <p className="guide-panel-empty">No body.</p>
        )}
        <Failures doc={doc} />
      </Panel>
    </div>
  );
};

/** Where an operation is served: its route in this page's routes stage, or where its unchanged route is declared. */
const ServedBy: FC<OperationProps> = ({ operation }) => {
  if (operation.route) {
    return (
      <button type="button" className="guide-jump" onClick={() => jump(anchors.route(operation.route ?? ''))}>
        its route, below ↓
      </button>
    );
  }
  if (!operation.declared) return <span className="text-muted-foreground">no route at the head</span>;
  const file = operation.declared.path.split('/').at(-1);
  return (
    <span title={operation.declared.path}>
      {file}:{operation.declared.line} <span className="text-muted-foreground">(its route’s code is unchanged)</span>
    </span>
  );
};

/** What is there to open rather than read through: an operation's own documentation, and its every field. */
const Reference: FC<OperationProps> = ({ operation }) => {
  const description = (operation.after ?? operation.before)?.description;
  return (
    <>
      {description ? (
        <details className="guide-fold">
          <summary>What its documentation says</summary>
          <MarkdownBody text={description} />
        </details>
      ) : null}
      <details className="guide-fold">
        <summary>Every parameter, field and response{operation.change === 'changed' ? ', compared' : ''}</summary>
        <OperationDocsView
          docs={{
            before: operation.before ? { doc: operation.before, contract: '' } : null,
            after: operation.after ? { doc: operation.after, contract: '' } : null
          }}
          kind={operation.change}
        />
      </details>
    </>
  );
};

/** One operation version: what it is, what its change means, how it is called, and what calls it. */
const OperationCard: FC<OperationProps> = ({ operation }) => {
  const reading = useGuide();
  const doc = operation.after ?? operation.before;
  return (
    <article
      id={anchors.operation(operation.key)}
      className={cn('guide-card', breaks(operation) && 'guide-card-attention')}
    >
      <header className="guide-card-head">
        <ChangeBadge change={operation.change}>{changeWords[operation.change]}</ChangeBadge>
        <Method method={operation.method} />
        <code className="guide-path">{operation.path}</code>
        <span className="guide-card-id">
          <code>{operation.id}</code> v{operation.version} · <Release operation={operation} />
        </span>
      </header>
      <div className="guide-card-body">
        {operation.summary ? <h4 className="guide-card-title">{operation.summary}</h4> : null}
        <p className={cn('guide-consequence', breaks(operation) && 'guide-consequence-attention')}>
          {consequence(operation)}
        </p>
        <AgentNote note={noteOn(reading, `operation:${operation.key}`)} />
        {doc ? <Call operation={operation} doc={doc} /> : null}
        <dl className="guide-facts">
          <dt>Served by</dt>
          <dd>
            <ServedBy operation={operation} />
          </dd>
          <dt>Called from</dt>
          <dd>
            <UsageList uses={operation.usedBy}>Nothing in this workspace calls it.</UsageList>
          </dd>
        </dl>
        <Reference operation={operation} />
      </div>
    </article>
  );
};

interface OperationIndexProps {
  operations: readonly OperationGuide[];
}

/** Every changed operation in a line each, to see the whole surface before reading any of it. */
const OperationIndex: FC<OperationIndexProps> = ({ operations }) => (
  <table className="guide-index">
    <tbody>
      {operations.map(operation => (
        <tr key={operation.key} onClick={() => jump(anchors.operation(operation.key))}>
          <td>
            <ChangeBadge change={operation.change}>{changeWords[operation.change]}</ChangeBadge>
          </td>
          <td>
            <Method method={operation.method} />
          </td>
          <td className="guide-index-path">
            <code>{operation.path}</code>
          </td>
          <td className="guide-index-id">
            <code>{operation.id}</code> v{operation.version}
          </td>
          <td>
            <Release operation={operation} />
          </td>
          <td className="guide-index-uses">
            {operation.usedBy.length
              ? `${operation.usedBy.length} caller${operation.usedBy.length === 1 ? '' : 's'}`
              : '—'}
          </td>
        </tr>
      ))}
    </tbody>
  </table>
);

/** Said first when a change reaches clients already released: which operations, and why it matters. */
const Breaking: FC<OperationIndexProps> = ({ operations }) => {
  const broken = operations.filter(breaks);
  if (!broken.length) return null;
  return (
    <div className="guide-attention" role="note">
      <WarningIcon weight="fill" className="mt-0.5 size-4 shrink-0" />
      <p>
        <strong>
          {broken.length} released operation {broken.length === 1 ? 'version is' : 'versions are'} changed or retired.
        </strong>{' '}
        Clients built against a release call {broken.length === 1 ? 'it' : 'them'} as{' '}
        {broken.length === 1 ? 'it was' : 'they were'}:{' '}
        {broken.map((operation, index) => (
          <span key={operation.key}>
            {index ? ', ' : ''}
            <button type="button" className="guide-jump" onClick={() => jump(anchors.operation(operation.key))}>
              {operation.id} v{operation.version}
            </button>
          </span>
        ))}
        .
      </p>
    </div>
  );
};

interface GeneratedProps {
  /** The API's own document and manifest. */
  contracts: readonly GuideFile[];
  /** What was generated from them, in the SDK and CLI. */
  generated: readonly GuideFile[];
}

/** The document the operations were read from and the SDK and CLI generated from it: there to open, not to read. */
const Generated: FC<GeneratedProps> = ({ contracts, generated }) => {
  const { review } = useGuide();
  const all = [...contracts, ...generated];
  if (!all.length) return null;
  const signoff = review.checks.find(check => check.name === GENERATED_SIGNOFF);
  const signed = signoff?.state === 'success';
  const additions = all.reduce((sum, file) => sum + file.additions, 0);
  const deletions = all.reduce((sum, file) => sum + file.deletions, 0);
  return (
    <details className="guide-generated">
      <summary>
        <span>
          <strong>{all.length} generated files</strong>: the API document, and the SDK and CLI written from it
        </span>
        <span className="additions">+{additions.toLocaleString('en')}</span>
        <span className="deletions">−{deletions.toLocaleString('en')}</span>
      </summary>
      <p className="guide-generated-proof">
        <CheckMark state={signoff?.state ?? 'pending'} />
        {signed
          ? 'Regenerated at this commit with nothing changed (signoff/generated): what is here is what the generators write.'
          : 'Not signed off as current at this commit: run pnpm signoff generated before trusting them unread.'}
      </p>
      {all.map(file => (
        <FileBlock key={file.path} file={file} />
      ))}
    </details>
  );
};

interface OperationsStageProps {
  stage: OperationsStageData;
}

export const OperationsStage: FC<OperationsStageProps> = ({ stage }) => (
  <>
    <Breaking operations={stage.operations} />
    {stage.operations.length > 1 ? <OperationIndex operations={stage.operations} /> : null}
    {stage.operations.map(operation => (
      <OperationCard key={operation.key} operation={operation} />
    ))}
    <Generated contracts={stage.files} generated={stage.generated} />
  </>
);

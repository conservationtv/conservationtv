import { spawn } from 'node:child_process';
import { z } from 'zod';
import {
  PageNotesSchema,
  type GuideFile,
  type GuideNotes,
  type GuidePage,
  type GuideReport,
  type PageNotes,
  type Stage
} from '../guide.ts';
import type { Checkout } from './checkout.ts';

// An agent's notes on a guide, made only when asked for (`pnpm signoff guide --notes`): the guide itself never needs
// them. Each page is briefed on its own: what the pull request says of itself, the page's stages and what the guide
// worked out about them, and its hand-written diffs. The agent answers with a few sentences on the page, a line on
// each stage, and notes on whichever things are worth one, keyed by what the guide already lists; a note on anything
// else is dropped, so a note can only ever sit beside something the guide found for itself.

/** The command a brief is piped to, which prints its answer as JSON: Claude Code, without tools, unless told otherwise. */
const AGENT = process.env.GUIDE_AGENT ?? 'claude';
/** How many of a file's diff lines a brief carries, and how many a whole page's may add up to. */
const FILE_LINES = 500;
const PAGE_LINES = 6000;
/** How many pages are briefed at once. */
const AT_ONCE = 3;

/** What the pull request says of itself, for the agent to read the change in the light of. */
export interface About {
  title: string;
  body: string;
}

/** The things of a stage a note may be written on, each by its key and with what the guide says of it. */
function itemsOf(stage: Stage): [key: string, about: string][] {
  const files = stage.files
    .filter(file => !file.folded)
    .map((file): [string, string] => [file.path, `file, +${file.additions} −${file.deletions}`]);
  if (stage.kind === 'operations') {
    const operations = stage.operations.map((operation): [string, string] => [
      `operation:${operation.key}`,
      `${operation.change} operation, ${operation.method} ${operation.path}, ${operation.released ? `released in ${operation.released}` : 'unreleased'}, ${operation.usedBy.length} callers in the workspace`
    ]);
    return [...operations, ...files];
  }
  if (stage.kind === 'database') {
    const migrations = stage.migrations.map((migration): [string, string] => [
      `migration:${migration.name}`,
      `migration; ${migration.statements.filter(statement => statement.flag).length} statements change or delete rows`
    ]);
    return [...migrations, ...files];
  }
  if (stage.kind === 'exports') {
    const exported = stage.exports.map((each): [string, string] => [
      `export:${each.name}`,
      `${each.change} ${each.kind}, used in ${each.usedBy.length} places`
    ]);
    return [...exported, ...files];
  }
  return files;
}

/** Every key a page's notes may use. */
function keysOf(page: GuidePage): Set<string> {
  return new Set(page.stages.flatMap(stage => itemsOf(stage).map(([key]) => key)));
}

/** A file's diff for a brief: cut short when long, and said to be. */
function patchOf(checkout: Checkout, file: GuideFile, room: number): string {
  const lines = (checkout.patch(file.path) ?? '').split('\n');
  const kept = lines.slice(0, Math.min(FILE_LINES, room));
  const cut = lines.length > kept.length ? `\n… ${lines.length - kept.length} more lines not shown` : '';
  return `${kept.join('\n')}${cut}`;
}

const INSTRUCTIONS = `You are writing margin notes for a code review guide. A reviewer reads one page of the guide, top to bottom: one project of a monorepo, in stages. Everything factual on the page (what changed, what calls what, which tables, which operations) is already worked out and shown. Your notes sit beside it, marked as an agent's.

Write only what helps the reviewer read faster or look harder:
- "summary": at most three sentences, sixty words in all, on what this project's part of the change is and how it hangs together. Not a list of files or tables.
- "stages": for a stage worth a remark, one or two short sentences on what to look for in it in this pull request. Leave a stage out when there is nothing to add.
- "items": for a file, operation, migration or export worth a note, "says" (one or two sentences: what it does that its name and diff don't make obvious, or how it fits) and "checks" (at most three specific things to verify, each about something that is in the diff: an edge case, an ordering, an assumption, a missing case). Leave an item out when you have nothing specific to say; most small files need no note.

Rules: British spelling. Plain statements, no praise, no hedging, no restating the diff line by line. Never claim something you cannot see in the brief. A check must be answerable by reading the code named; do not ask for tests or documentation in general. Use only the item keys listed, exactly as written.

Answer with one JSON object: {"summary": string, "stages": {"<stage id>": string}, "items": {"<key>": {"says": string, "checks": string[]}}}.`;

/** One page's brief: the instructions, what the pull request says of itself, then each stage with its items and diffs. */
export function briefOf(checkout: Checkout, page: GuidePage, about: About): string {
  let room = PAGE_LINES;
  const stages = page.stages.map(stage => {
    const items = itemsOf(stage);
    const listed = items.map(([key, said]) => `- \`${key}\`: ${said}`).join('\n');
    const diffs = stage.files
      .filter(file => !file.folded)
      .map(file => {
        const patch = patchOf(checkout, file, room);
        room = Math.max(0, room - patch.split('\n').length);
        const units = file.units.map(unit => `${unit.name} (${unit.status})`).join(', ');
        return `#### ${file.path}\n${units ? `Changed units: ${units}\n` : ''}\`\`\`diff\n${patch}\n\`\`\``;
      });
    return `### Stage \`${stage.id}\`: ${stage.title}\n${stage.blurb}\n\nItems:\n${listed || '(none)'}\n\n${diffs.join('\n\n')}`;
  });
  return [
    INSTRUCTIONS,
    `# The pull request\n${about.title}\n\n${about.body}`,
    `# The page: ${page.name} (${page.dir || 'the repository itself'})\n${page.description ?? ''}`,
    ...stages
  ].join('\n\n');
}

/**
 * A page's notes as an agent may write them: a part left out is taken as empty rather than failing the page, and what
 * is empty is dropped afterwards.
 */
const WrittenSchema = z.object({
  summary: z.string().catch(''),
  stages: z.record(z.string(), z.string()).catch({}),
  items: z.record(z.string(), z.object({ says: z.string().catch(''), checks: z.array(z.string()).catch([]) })).catch({})
});
type Written = z.output<typeof WrittenSchema>;

/** What Claude Code prints for `--output-format json`: the answer as text, or already as the object asked for. */
const AnswerSchema = z.object({ result: z.string().optional(), structured_output: z.json().optional() });
type Answer = z.output<typeof AnswerSchema>;

/** The JSON object in a text that may have prose or a code fence around it. */
function objectIn(text: string): string {
  const [from, to] = [text.indexOf('{'), text.lastIndexOf('}')];
  return from >= 0 && to > from ? text.slice(from, to + 1) : text;
}

/** Pipes a brief to the agent and reads what it prints as a page's notes. */
function ask(brief: string): Promise<PageNotes> {
  const args = AGENT === 'claude' ? ['-p', '--output-format', 'json', '--tools', '', '--no-session-persistence'] : [];
  return new Promise((resolve, reject) => {
    const child = spawn(AGENT, args, { stdio: ['pipe', 'pipe', 'inherit'] });
    const chunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.on('error', reject);
    child.on('close', code => {
      // Claude Code wraps the answer; any other command prints the notes themselves.
      try {
        if (code !== 0) throw new Error(`${AGENT} exited with ${code}.`);
        const printed = Buffer.concat(chunks).toString('utf8');
        const answer: Answer = AnswerSchema.catch({}).parse(JSON.parse(objectIn(printed)));
        const notes = answer.structured_output ?? JSON.parse(objectIn(answer.result ?? printed));
        const written: Written = WrittenSchema.parse(notes);
        resolve(PageNotesSchema.parse(written));
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
    // An agent that exits before reading the whole brief closes the pipe: that is its failure, not the run's.
    child.stdin.on('error', reject);
    child.stdin.end(brief);
  });
}

/** A page's notes with only what the page has: a stage it shows, an item the guide lists. */
function kept(page: GuidePage, notes: PageNotes): PageNotes {
  const stages = new Set(page.stages.map(stage => stage.id));
  const keys = keysOf(page);
  return {
    summary: notes.summary,
    stages: Object.fromEntries(Object.entries(notes.stages).filter(([id]) => stages.has(id))),
    items: Object.fromEntries(
      Object.entries(notes.items).filter(([key, note]) => keys.has(key) && (note.says || note.checks.length))
    )
  };
}

/** What asking for notes came to: the notes for the pages that got them, and why any page did not. */
export interface NotesOutcome {
  notes: GuideNotes;
  failures: string[];
}

/** Notes on every page of a guide, a few pages at a time. A page the agent fails on is left without notes. */
export async function notesFor(checkout: Checkout, guide: GuideReport, about: About): Promise<NotesOutcome> {
  const pages: Record<string, PageNotes> = {};
  const failures: string[] = [];
  for (let index = 0; index < guide.pages.length; index += AT_ONCE) {
    await Promise.all(
      guide.pages.slice(index, index + AT_ONCE).map(async page => {
        try {
          pages[page.id] = kept(page, await ask(briefOf(checkout, page, about)));
        } catch (error) {
          const why = error instanceof z.ZodError ? 'its answer was not notes' : String(error);
          failures.push(`No notes on ${page.name}: ${why}`);
        }
      })
    );
  }
  return { notes: { sha: guide.sha, by: AGENT, pages }, failures };
}

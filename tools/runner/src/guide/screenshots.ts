import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { GuidePage, GuideReport, ScreenGuide, ScreenShot } from '../guide.ts';
import {
  BUILDS,
  buildWeb,
  filesUnder,
  installedWorktree,
  removeWorktree,
  run,
  SCENARIOS
} from '../report-scenarios.ts';
import { ScenarioReportSchema, SCENARIOS_FILE, type ScenarioReport, type ScenarioShot } from '../scenarios.ts';
import type { FileUpload } from '../upload.ts';

// Screenshots of the web app's changed screens for the guide: a quick form of the scenarios report. Only the pages
// whose routes the pull request touched, in one generated world, light, at desktop size, at the head alone: nothing is
// built at the merge base and nothing is compared. Each shot is put on its screen in the guide and uploaded under the
// guide's run, at `screens/…`.

/** The one world every screen is shot in. */
const SCENARIO = 'typical';
/** Where the shots are kept under the guide's run. */
const FOLDER = 'screens';

/**
 * The scenarios package's page for a route of the web app: an organisation's pages by their path after the
 * organisation (`/outputs/:outputId` is `outputs/detail`), the rest by their own. Null for a route it doesn't capture.
 */
export function pageIdOf(route: string): string | null {
  const organisation = route.match(/^\/organisations\/:organisationId(\/.*)?$/u);
  const rest = organisation ? (organisation[1] ?? '') : route;
  if (organisation && !rest) return 'home';
  const id = rest
    .replace(/^\//u, '')
    .replace(/\/:[^/]+$/u, '/detail')
    .replace(/\/new$/u, '');
  return id && !id.includes(':') ? id : null;
}

/** Every screen of every web page that has one, with the page it is on. */
function screensOf(guide: GuideReport): [GuidePage, ScreenGuide][] {
  return guide.pages.flatMap(page =>
    page.stages.flatMap(stage =>
      stage.kind === 'screens' ? stage.screens.map((screen): [GuidePage, ScreenGuide] => [page, screen]) : []
    )
  );
}

/** The head's web app, built: from the cache the scenarios report keeps by commit, else built in this checkout. */
function webBuild(head: string, sha: string): string {
  const cached = path.join(BUILDS, sha);
  if (!existsSync(path.join(cached, 'index.html'))) return buildWeb(head, sha);
  // Touched, so the scenarios report's pruning keeps it.
  const now = new Date();
  utimesSync(cached, now, now);
  return cached;
}

/** Shoots the pages in the one world with the head's scenarios package, into `out`. */
function shoot(head: string, web: string, sha: string, pages: readonly string[], out: string): ScenarioReport {
  const scenarios = path.join(head, SCENARIOS);
  run(path.join(scenarios, 'node_modules', '.bin', 'playwright'), ['install', '--only-shell', 'chromium'], head);
  const args = ['src/cli.ts', 'report', '--web', web, '--commit', sha, '--label', 'guide', '--out', out];
  args.push('--scenarios', SCENARIO, '--random', '0', '--themes', 'light', '--viewports', 'desktop');
  args.push('--pages', pages.join(','));
  run(path.join(scenarios, 'node_modules', '.bin', 'tsx'), args, scenarios);
  return ScenarioReportSchema.parse(JSON.parse(readFileSync(path.join(out, SCENARIOS_FILE), 'utf8')));
}

/** Shoots the pages in a worktree of the head with its own install, removed once the shots are taken. */
function shootAtHead(root: string, sha: string, pages: readonly string[], out: string): ScenarioReport {
  const head = installedWorktree(root, sha, ['@conservationtv/web...', '@conservationtv/studio-scenarios...']);
  try {
    return shoot(head, webBuild(head, sha), sha, pages, out);
  } finally {
    removeWorktree(root, head);
  }
}

/** A shot as a screen of the guide carries it. */
function asShot(shot: ScenarioShot): ScreenShot {
  return {
    scenario: shot.scenario,
    theme: shot.theme,
    viewport: shot.viewport,
    file: `${FOLDER}/${shot.file}`,
    issues: shot.issues
  };
}

/** What shooting the screens gave: the guide with its shots on its screens, the images to upload, and a line to log. */
export interface Shot {
  guide: GuideReport;
  uploads: FileUpload[];
  log: string;
  /** Removes the images from disk, once they are uploaded. */
  cleanup: () => void;
}

/** The guide with each changed screen's shots on it; the guide as it was when no screen of it can be shot. */
export function screenShots(root: string, sha: string, guide: GuideReport): Shot {
  const ids = [...new Set(screensOf(guide).flatMap(([, screen]) => pageIdOf(screen.path) ?? []))];
  const none: Shot = { guide, uploads: [], log: 'No changed screens to shoot.', cleanup: () => undefined };
  if (!ids.length) return none;
  const out = mkdtempSync(path.join(tmpdir(), 'guide-screens-'));
  const report = shootAtHead(root, sha, ids, out);
  // Only the pages asked for: the package matches a page by prefix too, so `outputs` would bring `outputs/detail`.
  const byPage = Map.groupBy(
    report.shots.filter(shot => ids.includes(shot.page)),
    shot => shot.page
  );
  const shotted: GuideReport = {
    ...guide,
    pages: guide.pages.map(page => ({
      ...page,
      stages: page.stages.map(stage =>
        stage.kind === 'screens'
          ? {
              ...stage,
              screens: stage.screens.map(screen => ({
                ...screen,
                shots: (byPage.get(pageIdOf(screen.path) ?? '') ?? []).map(asShot)
              }))
            }
          : stage
      )
    }))
  };
  const kept = new Set([...byPage.values()].flat().map(shot => shot.file));
  const uploads = filesUnder(out)
    .filter(file => kept.has(file))
    .map(file => ({ name: `${FOLDER}/${file}`, path: path.join(out, file) }));
  return {
    guide: shotted,
    uploads,
    log: `Shot ${kept.size} screens in ${SCENARIO}: ${ids.join(', ')}.`,
    cleanup: () => rmSync(out, { recursive: true, force: true })
  };
}

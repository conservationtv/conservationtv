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

function screensOf(guide: GuideReport): [GuidePage, ScreenGuide][] {
  return guide.pages.flatMap(page =>
    page.stages.flatMap(stage =>
      stage.kind === 'screens' ? stage.screens.map((screen): [GuidePage, ScreenGuide] => [page, screen]) : []
    )
  );
}

function webBuild(head: string, sha: string): string {
  const cached = path.join(BUILDS, sha);
  if (!existsSync(path.join(cached, 'index.html'))) return buildWeb(head, sha);
  const now = new Date();
  utimesSync(cached, now, now);
  return cached;
}

function shoot(head: string, web: string, sha: string, pages: readonly string[], out: string): ScenarioReport {
  const scenarios = path.join(head, SCENARIOS);
  run(path.join(scenarios, 'node_modules', '.bin', 'playwright'), ['install', '--only-shell', 'chromium'], head);
  const args = ['src/cli.ts', 'report', '--web', web, '--commit', sha, '--label', 'guide', '--out', out];
  args.push('--scenarios', SCENARIO, '--random', '0', '--themes', 'light', '--viewports', 'desktop');
  args.push('--pages', pages.join(','));
  run(path.join(scenarios, 'node_modules', '.bin', 'tsx'), args, scenarios);
  return ScenarioReportSchema.parse(JSON.parse(readFileSync(path.join(out, SCENARIOS_FILE), 'utf8')));
}

function shootAtHead(root: string, sha: string, pages: readonly string[], out: string): ScenarioReport {
  const head = installedWorktree(root, sha, ['@conservationtv/web...', '@conservationtv/studio-scenarios...']);
  try {
    return shoot(head, webBuild(head, sha), sha, pages, out);
  } finally {
    removeWorktree(root, head);
  }
}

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
  cleanup: () => void;
}

export function screenShots(root: string, sha: string, guide: GuideReport): Shot {
  const ids = [...new Set(screensOf(guide).flatMap(([, screen]) => pageIdOf(screen.path) ?? []))];
  const none: Shot = { guide, uploads: [], log: 'No changed screens to shoot.', cleanup: () => undefined };
  if (!ids.length) return none;
  const out = mkdtempSync(path.join(tmpdir(), 'guide-screens-'));
  const report = shootAtHead(root, sha, ids, out);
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

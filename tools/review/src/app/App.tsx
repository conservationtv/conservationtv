import type { FC } from 'react';
import { PullListPage } from './pages/PullListPage.tsx';
import { PullPage } from './pages/PullPage.tsx';
import { ResultsPage } from './pages/ResultsPage.tsx';
import { Link } from './components/Link.tsx';
import { usePathname } from './router.ts';

const RESULTS = /^\/results\/([0-9a-f]{40})(?:\/([a-z][a-z0-9-]*))?\/?$/;
const PULL = /^\/pr\/(\d+)(?:\/(files|guide)(?:\/([a-z0-9-]+))?)?\/?$/;

export const App: FC = () => {
  const pathname = usePathname();
  if (pathname === '/') return <PullListPage />;
  const results = pathname.match(RESULTS);
  if (results?.[1]) return <ResultsPage sha={results[1]} signoff={results[2]} />;
  const pull = pathname.match(PULL);
  if (pull) {
    const tab = pull[2] === 'files' || pull[2] === 'guide' ? pull[2] : 'conversation';
    return <PullPage number={Number(pull[1])} tab={tab} chapter={pull[3]} />;
  }
  return (
    <main className="page narrow">
      <h1>Nothing here</h1>
      <p>
        Pull requests are at <code>/pr/&lt;number&gt;</code>. <Link to="/">See them all.</Link>
      </p>
    </main>
  );
};

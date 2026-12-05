import { PLAN_RULES } from './plan/rules.ts';
import { StreamUseRule } from './shows/rules.ts';

/**
 * Every rule the studio decides by: what `plan.rules.list` documents. The plan's (src/plan/rules.ts), and those a show
 * is operated by (src/shows/rules.ts). A rule left out of this list is one nobody can look up.
 */
export const STUDIO_RULES = [...PLAN_RULES, StreamUseRule] as const;

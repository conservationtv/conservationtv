import { z } from 'zod';

// Rules: the decisions a plan is made of, each written once as a pure function with a name, a description, and Zod
// schemas for what it takes and what it gives. A rule is declared as a schema is, and read the same way:
//
//   export const CopyCarrierRule = rule({
//     id: 'carrier.copy',
//     title: 'Who sends a copy on',
//     description: 'The agent running the gateway it is fed from, before the one running the gateway it arrives at.',
//     input: z.object({ … }),
//     output: CarrierSchema.nullable(),
//     run: input => …
//   });
//   export type CopyCarrierInput = rule.input<typeof CopyCarrierRule>;
//   export type CopyCarrierOutput = rule.output<typeof CopyCarrierRule>;
//
//   called      `CopyCarrierRule(input)`: the input is parsed, the function run, and what it gives parsed, so a rule
//               is never run on, and never gives, anything its schemas do not say. A rule calls other rules as it
//               would any function.
//   described   `catalogue([…rules])` lists each with its schemas as JSON Schema: documentation that is the code.
//   recorded    inside `recording(() => …)`, every rule that finishes adds what it decided (`{ rule, outcome }`), in
//               the order they finish, so whatever is being planned can carry the rules that planned it.
//
// A rule is for a decision someone will ask "why?" of. A lookup, a sort or a reshaping stays a plain function.

/** Marks a rule, so a plain function with the same properties is not taken for one where a rule is asked for. */
const RULE = Symbol.for('@conservationtv/rules/rule');

/** What a rule is declared with. */
export interface RuleDefinition<I extends z.ZodType, O extends z.ZodType> {
  /** Stable, dotted, and unique among the rules it is listed with: `carrier.copy`. What a decision is recorded under. */
  id: string;
  /** What it decides, as a short question or noun phrase: "Who sends a copy on". */
  title: string;
  /** How it decides, in a sentence or two that someone reading a plan can follow. */
  description: string;
  input: I;
  output: O;
  /** The decision: pure, from its input alone. */
  run: (input: z.output<I>) => z.input<O>;
}

/** What a rule says of itself: enough to list it, and to infer what it takes and gives. */
export interface RuleDescription<I extends z.ZodType = z.ZodType, O extends z.ZodType = z.ZodType> {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly input: I;
  readonly output: O;
}

/** A rule: called with its input, and carrying its own description. */
export interface Rule<I extends z.ZodType, O extends z.ZodType> extends RuleDescription<I, O> {
  (input: z.input<I>): z.output<O>;
  readonly [RULE]: true;
}

/** One thing a rule decided, as it is recorded: the rule's ID, and what it gave. */
export const DecisionSchema = z
  .object({
    rule: z.string().describe("The rule's ID, as the catalogue lists it."),
    outcome: z.unknown().describe("What the rule gave: its output, as the catalogue's schema for it says.")
  })
  .meta({ id: 'Decision' });
export type Decision = z.output<typeof DecisionSchema>;

/** A rule given something its input schema does not allow, or one that gave something its output schema does not. */
export class RuleError extends Error {
  constructor(
    readonly rule: string,
    readonly end: 'input' | 'output',
    readonly issues: z.core.$ZodIssue[]
  ) {
    super(`Rule ${rule} was ${end === 'input' ? 'given an invalid input' : 'about to give an invalid output'}`);
    this.name = 'RuleError';
  }
}

/** What is being recorded into, innermost last: rules run one inside another, never at once. */
const recorders: Decision[][] = [];

/** A value as its schema reads it: refused, by the rule and the end it was at, when the schema does not allow it. */
function parsed<S extends z.ZodType>(schema: S, value: z.input<S>, rule: string, end: RuleError['end']): z.output<S> {
  const result = schema.safeParse(value);
  if (!result.success) throw new RuleError(rule, end, result.error.issues);
  return result.data;
}

/** Declares a rule. */
export function rule<I extends z.ZodType, O extends z.ZodType>(definition: RuleDefinition<I, O>): Rule<I, O> {
  const { id, title, description, input, output, run } = definition;
  const call = (given: z.input<I>): z.output<O> => {
    const outcome = parsed(output, run(parsed(input, given, id, 'input')), id, 'output');
    recorders.at(-1)?.push({ rule: id, outcome });
    return outcome;
  };
  return Object.assign(call, { id, title, description, input, output, [RULE]: true as const });
}

// `rule.input<typeof SomeRule>` and `rule.output<typeof SomeRule>`, as `z.input` and `z.output` are of a schema: what
// the rule is called with, and what it gives.
export declare namespace rule {
  export type input<R extends RuleDescription> = z.input<R['input']>;
  export type output<R extends RuleDescription> = z.output<R['output']>;
}

/** What was run, and what every rule that finished inside it decided, in the order they finished. */
export interface Recorded<T> {
  result: T;
  decisions: Decision[];
}

/**
 * Runs something, recording each rule that finishes inside it. One recording inside another keeps its own: a rule is
 * recorded once, by the innermost.
 */
export function recording<T>(run: () => T): Recorded<T> {
  const decisions: Decision[] = [];
  recorders.push(decisions);
  try {
    return { result: run(), decisions };
  } finally {
    recorders.pop();
  }
}

/** A rule as documentation: what it is, and what it takes and gives as JSON Schema. */
export const RuleEntrySchema = z
  .object({
    id: z.string().describe('What a decision by it is recorded under.'),
    title: z.string().describe('What it decides.'),
    description: z.string().describe('How it decides.'),
    input: z.record(z.string(), z.unknown()).describe('What it takes, as JSON Schema.'),
    output: z.record(z.string(), z.unknown()).describe('What it gives, as JSON Schema.')
  })
  .meta({ id: 'RuleEntry' });
export type RuleEntry = z.output<typeof RuleEntrySchema>;

/** The rules listed with their schemas, by ID. Refuses two with one ID: a decision must name one rule. */
export function catalogue(rules: readonly RuleDescription[]): RuleEntry[] {
  const seen = new Set<string>();
  for (const { id } of rules) {
    if (seen.has(id)) throw new Error(`Two rules are called ${id}`);
    seen.add(id);
  }
  return [...rules]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map(({ id, title, description, input, output }) => ({
      id,
      title,
      description,
      input: z.toJSONSchema(input, { io: 'input', unrepresentable: 'any' }),
      output: z.toJSONSchema(output, { io: 'output', unrepresentable: 'any' })
    }));
}

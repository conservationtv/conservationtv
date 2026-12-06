import pLimit from 'p-limit';

// A report batch is usually about several subjects, and judging each asks the database the same few questions of its
// own subject: its last opinion, its metrics over a window, its reporters' opinions. Asked one at a time they are most
// of what a batch costs, each a statement of its own to build, send and decode. The subjects are judged side by side
// instead (src/health/consumer.ts), and what they ask in the same turn of the event loop goes as one statement.

/** A question, answered with the others asked in the same turn of the event loop. */
export type Asked<Ask, Answer> = (ask: Ask) => Promise<Answer>;

/** Takes statements in turn: a transaction is one connection. */
export type InTurn = <Result>(run: () => Promise<Result>) => Promise<Result>;

/** One statement at a time, in the order they were started. */
export function oneAtATime(): InTurn {
  return pLimit(1);
}

interface Waiting<Ask, Answer> {
  ask: Ask;
  resolve(answer: Answer): void;
  reject(failure: Error): void;
}

/**
 * Answer every question asked in one turn of the event loop with one `load` of them all, which returns an answer for
 * each, in their order. The load starts on a timer rather than a microtask: those asking are each some awaits deep,
 * so they resume over several rounds of microtasks, and a timer runs once they have all asked. A load that fails
 * fails each question it carried.
 */
export function together<Ask, Answer>(inTurn: InTurn, load: (asks: Ask[]) => Promise<Answer[]>): Asked<Ask, Answer> {
  let waiting: Waiting<Ask, Answer>[] = [];
  // Take what has been asked, so what is asked meanwhile waits for the next load; then load it, and answer each, or
  // fail each with what the load failed with.
  const flush = async () => {
    const asked = waiting;
    waiting = [];
    try {
      const asks = asked.map(each => each.ask);
      const answers = await inTurn(() => load(asks));
      if (answers.length !== asked.length) throw new Error(`${asked.length} asked, ${answers.length} answered`);
      // SAFETY: an answer for each question, in their order, as just checked.
      asked.forEach((each, index) => each.resolve(answers[index] as Answer));
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      for (const each of asked) each.reject(failure);
    }
  };
  return ask =>
    new Promise<Answer>((resolve, reject) => {
      if (waiting.length === 0) setTimeout(() => void flush(), 0);
      waiting.push({ ask, resolve, reject });
    });
}

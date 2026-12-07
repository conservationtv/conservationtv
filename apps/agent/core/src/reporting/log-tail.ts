import { getTextFormatter, type LogLevel, type LogRecord, type Sink } from '@logtape/logtape';
import { randomUUID } from 'node:crypto';
import { createStore } from '@conservationtv/store';
import { Observable, Subject } from 'rxjs';

const KEPT_LINES = 1_000;

/** One line the agent logged. */
export interface LogLine {
  /** One more than the line before: the position to follow on from. */
  sequence: number;
  /** When it was logged, in milliseconds since the epoch. */
  timestamp: number;
  level: LogLevel;
  category: string;
  /** The message, with its values in place. */
  message: string;
}

const messageFormatter = getTextFormatter({ format: ({ message }) => message });
const messageOf = (record: LogRecord): string => messageFormatter(record).trimEnd();

export interface LogPosition {
  run: string;
  sequence: number;
}

export class LogTail {
  /** This tail's own ID: its sequence numbers mean nothing to a reader of another. */
  readonly run: string = randomUUID();
  private readonly kept: LogLine[] = [];
  private readonly added = new Subject<LogLine>();
  private sequence = 0;

  /** A logtape sink that keeps each record as a line. */
  readonly sink: Sink = record => {
    this.sequence += 1;
    const line: LogLine = {
      sequence: this.sequence,
      timestamp: record.timestamp,
      level: record.level,
      category: record.category.join('.'),
      message: messageOf(record)
    };
    this.kept.push(line);
    if (this.kept.length > KEPT_LINES) this.kept.shift();
    this.added.next(line);
  };

  /** The kept lines after `after`, oldest first; all of them without it, or when it is of another run. */
  latest(after?: LogPosition): LogLine[] {
    const sequence = after?.run === this.run ? after.sequence : 0;
    return this.kept.filter(line => line.sequence > sequence);
  }

  /**
   * The kept lines after `after` together, as `latest` gives them (perhaps none), then each new one alone as it is
   * logged. Never completes. The kept lines are given and the new ones followed in the same turn, so none logged in
   * between is missed.
   */
  follow(after?: LogPosition): Observable<LogLine[]> {
    return new Observable<LogLine[]>(subscriber => {
      subscriber.next(this.latest(after));
      return this.added.subscribe(line => subscriber.next([line]));
    });
  }
}

export const [withLogTail, useLogTail] = createStore<LogTail>('logTail');

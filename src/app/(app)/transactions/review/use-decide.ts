'use client';

import { useState } from 'react';
import type { TransferPair } from '@/lib/transfer-pairs';
// Relative, not `@/`: the client-bundle guard cannot tell a 'use server' file from a database module.
import { dismissPossibleDuplicateAction, keepPossibleDuplicateAction } from '../actions';
import { confirmTransferPairAction, dismissTransferPairAction } from '../transfer-pair-actions';
import { NO_ANSWER } from '../words';
import { undoDeleteOneAction, undoKeepBothAction, undoNotATransferAction, undoReviewAction } from './review-actions';
import type { HeldRow, ReviewData } from './types';

export type Question = { kind: 'pair'; pair: TransferPair } | { kind: 'held'; row: HeldRow };

/** What the server said; `at` is when it did it, by its own clock. */
interface Reply {
  error?: string;
  at?: string;
}
type Call<T extends Reply = Reply> = () => Promise<T>;

export interface Answer {
  /** What happened, in one line. */
  said: string;
  /** Null when there is nothing to undo. */
  undo: Call | null;
}

export interface DecideLine {
  key: string;
  question: Question;
  /** Null while it waits for one. */
  answer: Answer | null;
}

/** The last thing done here to one question. */
interface Touched {
  question: Question;
  at: string;
  /** Null once undone. */
  answer: Answer | null;
  cleared?: true;
}

const keyOf = (question: Question): string =>
  question.kind === 'pair' ? `pair:${question.pair.out.id}:${question.pair.in.id}` : `held:${question.row.id}`;

/** Transfers first, newest first; then what was held back, longest first. An answer moves nothing. */
function byPlace({ question: a }: DecideLine, { question: b }: DecideLine): number {
  if (a.kind === 'pair') return b.kind === 'pair' ? b.pair.out.date.localeCompare(a.pair.out.date) || b.pair.out.id - a.pair.out.id : -1;
  return b.kind === 'pair' ? 1 : a.row.heldAt.localeCompare(b.row.heldAt) || a.row.id - b.row.id;
}

/**
 * The server's questions with this visit's answers in their places. A read newer than an answer
 * wins when it asks again. `asking` waits for its reply, and the page may be read again before that.
 */
function linesOf(data: ReviewData, touched: Readonly<Record<string, Touched>>, asking: Question | null): DecideLine[] {
  const lines = new Map<string, DecideLine>();
  const wait = (question: Question) => lines.set(keyOf(question), { key: keyOf(question), question, answer: null });
  for (const pair of data.pairs) wait({ kind: 'pair', pair });
  for (const row of data.held) wait({ kind: 'held', row });
  for (const [key, { question, at, answer, cleared }] of Object.entries(touched)) {
    const older = data.at <= at;
    if (!older && lines.has(key)) continue;
    if (answer !== null && cleared !== true) lines.set(key, { key, question, answer });
    else if (answer === null && older) wait(question);
    else lines.delete(key);
  }
  if (asking !== null && !lines.has(keyOf(asking))) wait(asking);
  return [...lines.values()].sort(byPlace);
}

/** The questions that are about two entries rather than a store: one move seen twice, or one purchase held back. */
export function useDecide(data: ReviewData, say: (text: string) => void, focusSoon: (names: string[]) => void) {
  const [touched, setTouched] = useState<Record<string, Touched>>({});
  const [asking, setAsking] = useState<Question | null>(null);
  const [error, setError] = useState<{ key: string; text: string } | null>(null);
  const lines = linesOf(data, touched, asking);

  const send = async <T extends Reply>(question: Question, call: Call<T>, done: (reply: T) => Answer | null) => {
    if (asking !== null) return;
    const key = keyOf(question);
    setAsking(question);
    setError(null);
    let reply: T | { error: string };
    try {
      reply = await call();
    } catch {
      reply = { error: NO_ANSWER };
    }
    setAsking(null);
    if (reply.error !== undefined) {
      setError({ key, text: reply.error });
      return;
    }
    const answer = done(reply as T);
    const at = (reply as T).at ?? data.at;
    setTouched((before) => ({ ...before, [key]: { question, at, answer } }));
    say(answer?.said ?? 'Undone. It is a question again.');
    focusSoon([answer === null ? key : `undo-${key}`]);
  };

  return {
    lines,
    left: lines.filter((line) => line.answer === null).length,
    busy: asking !== null,
    error,
    markPair: (pair: TransferPair) =>
      send({ kind: 'pair', pair }, () => confirmTransferPairAction({}, pairForm(pair)), ({ changeId }) => ({
        said: 'Marked as a transfer, so it is not counted as spending.',
        undo: typeof changeId === 'number' ? () => undoReviewAction({ changeIds: [changeId], withLater: true }) : null,
      })),
    dismissPair: (pair: TransferPair) =>
      send({ kind: 'pair', pair }, () => dismissTransferPairAction({}, pairForm(pair)), () => ({
        said: 'Not a move between your accounts. Both stay as they are.',
        undo: () => undoNotATransferAction({ outId: pair.out.id, inId: pair.in.id }),
      })),
    keepHeld: (row: HeldRow) =>
      send({ kind: 'held', row }, () => keepPossibleDuplicateAction({}, heldForm(row)), () => ({
        said: row.twin === null ? 'Kept, so it is counted now.' : 'Kept both, so this one is counted too.',
        undo: () => undoKeepBothAction({ setAsideId: row.id }),
      })),
    dropHeld: (row: HeldRow) =>
      send({ kind: 'held', row }, () => dismissPossibleDuplicateAction({}, heldForm(row)), () => ({
        said: 'Deleted. Later imports leave it out too.',
        undo: () => undoDeleteOneAction({ setAsideId: row.id }),
      })),
    undo: ({ question, answer }: DecideLine) => (answer === null || answer.undo === null ? undefined : send(question, answer.undo, () => null)),
    /** Puts the answers away; what still waits stays. */
    clear() {
      setTouched((before) => Object.fromEntries(Object.entries(before).map(([key, one]) => [key, one.answer === null ? one : { ...one, cleared: true }])));
      setError(null);
      focusSoon([]);
    },
  };
}

function pairForm(pair: TransferPair): FormData {
  const form = new FormData();
  form.set('outId', String(pair.out.id));
  form.set('inId', String(pair.in.id));
  return form;
}

function heldForm(row: HeldRow): FormData {
  const form = new FormData();
  form.set('setAsideId', String(row.id));
  return form;
}

export type Decide = ReturnType<typeof useDecide>;

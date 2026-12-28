'use client';

import { useState } from 'react';
import type { TransferPair } from '@/lib/transfer-pairs';
// Relative, not `@/`: the client-bundle guard cannot tell a 'use server' file from a database module.
import { dismissPossibleDuplicateAction, keepPossibleDuplicateAction, type ActionState } from '../actions';
import { confirmTransferPairAction, dismissTransferPairAction } from '../transfer-pair-actions';
import { NO_ANSWER } from '../words';
import { undoReviewAction } from './review-actions';
import type { HeldRow, ReviewData } from './types';

export const pairKey = (pair: TransferPair): string => `pair:${pair.out.id}:${pair.in.id}`;
export const heldKey = (row: HeldRow): string => `held:${row.id}`;

export interface MarkedPair {
  pair: TransferPair;
  /** Null when there is nothing to undo. */
  changeId: number | null;
}

type Answer = ActionState & { changeId?: number | null };

/** The questions that are about two entries rather than a store: one move seen twice, or one purchase held back. */
export function useDecide(data: ReviewData, say: (text: string) => void, focusSoon: (names: string[]) => void) {
  // Answered here; the next read of the page leaves them out itself.
  const [settled, setSettled] = useState<ReadonlySet<string>>(new Set());
  const [marked, setMarked] = useState<MarkedPair[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<{ key: string; text: string } | null>(null);

  const pairs = data.pairs.filter((pair) => !settled.has(pairKey(pair)));
  const held = data.held.filter((row) => !settled.has(heldKey(row)));

  const ask = async (key: string, call: () => Promise<Answer>): Promise<Answer | null> => {
    if (busy !== null) return null;
    setBusy(key);
    setError(null);
    let answer: Answer;
    try {
      answer = await call();
    } catch {
      answer = { error: NO_ANSWER };
    }
    setBusy(null);
    if (answer.error === undefined) return answer;
    setError({ key, text: answer.error });
    return null;
  };

  const settle = (key: string) => {
    setSettled((before) => new Set(before).add(key));
    const next = [...pairs.map(pairKey), ...held.map(heldKey)].filter((one) => one !== key)[0];
    focusSoon(next === undefined ? [] : [next]);
  };

  const pairForm = (pair: TransferPair) => {
    const form = new FormData();
    form.set('outId', String(pair.out.id));
    form.set('inId', String(pair.in.id));
    return form;
  };
  const heldForm = (row: HeldRow) => {
    const form = new FormData();
    form.set('setAsideId', String(row.id));
    return form;
  };

  return {
    pairs,
    held,
    marked,
    busy,
    error,
    async markPair(pair: TransferPair) {
      const key = pairKey(pair);
      const answer = await ask(key, () => confirmTransferPairAction({}, pairForm(pair)));
      if (answer === null) return;
      setSettled((before) => new Set(before).add(key));
      setMarked((before) => [...before, { pair, changeId: answer.changeId ?? null }]);
      say('Marked as a transfer, so it is not counted as spending.');
      focusSoon([`undo-${key}`]);
    },
    async unmarkPair({ pair, changeId }: MarkedPair) {
      const key = pairKey(pair);
      if (changeId === null) return;
      if ((await ask(key, () => undoReviewAction({ changeIds: [changeId], withLater: true }))) === null) return;
      setMarked((before) => before.filter((one) => one.pair !== pair));
      setSettled((before) => new Set([...before].filter((one) => one !== key)));
      say('Undone.');
      focusSoon([key]);
    },
    async dismissPair(pair: TransferPair) {
      const key = pairKey(pair);
      if ((await ask(key, () => dismissTransferPairAction({}, pairForm(pair)))) === null) return;
      say('Kept as two separate purchases.');
      settle(key);
    },
    async keepHeld(row: HeldRow) {
      const key = heldKey(row);
      if ((await ask(key, () => keepPossibleDuplicateAction({}, heldForm(row)))) === null) return;
      say('Kept both.');
      settle(key);
    },
    async dropHeld(row: HeldRow) {
      const key = heldKey(row);
      if ((await ask(key, () => dismissPossibleDuplicateAction({}, heldForm(row)))) === null) return;
      say('Deleted the second copy.');
      settle(key);
    },
    clearMarked() {
      setMarked([]);
      focusSoon([]);
    },
  };
}

export type Decide = ReturnType<typeof useDecide>;

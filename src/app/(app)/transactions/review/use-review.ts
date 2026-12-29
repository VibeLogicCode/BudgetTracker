'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReviewRow } from '@/lib/review';
import { money, NO_ANSWER } from '../words';
import type { PanelData, SavedRow } from '../row-types';
// Relative, not `@/`: the client-bundle guard cannot tell a 'use server' file from a database module.
import { loadPanelAction } from '../row-actions';
import { fileReviewAction, setReviewNextTimeAction, setReviewPersonAction, undoReviewAction } from './review-actions';
import { UNDO_FOR_MS, type FileItem, type Refused, type ReviewData, type ReviewLine } from './types';
import {
  categoryOf,
  filedAs,
  hasStore,
  isIncluded,
  reviewView,
  spotsOf,
  withoutRows,
  type AskLine,
  type Draft,
  type FiledGroup,
  type FiledRow,
  type NextChoice,
  type Pin,
  type Spot,
} from './view';
import { lateWords, plural } from './words';

/** Where on the tab a sentence belongs: the list, the filed lines, the bar at the foot, or one asking store. */
export type Place = 'check' | 'filed' | 'note' | `ask:${string}`;

export interface Said {
  place: Place;
  text: string;
  tone: 'error' | 'info';
}

/** The newest thing filed: read out once, and on a phone shown at the foot with its Undo. */
export interface Note {
  text: string;
  /** The changes its Undo takes back. */
  undo: readonly number[];
}

/** One store's part of a press. */
interface Part {
  key: string;
  name: string;
  rows: ReviewRow[];
  categoryId: number;
  /** Left out, every purchase keeps the person it has. */
  personId?: number | null;
  nextTime: 'file' | 'ask' | 'keep';
  draft?: Draft;
}

const CLOCK_MS = 30_000;

function omit<T>(record: Readonly<Record<string, T>>, keys: readonly (string | number)[]): Record<string, T> {
  const gone = new Set(keys.map(String));
  return Object.fromEntries(Object.entries(record).filter(([key]) => !gone.has(key)));
}

/** This visit's state and everything the Review tab can do. Nothing here is lost when a request fails. */
export function useReview(data: ReviewData, categoryName: (id: number) => string, focusSoon: (names: string[]) => void) {
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [people, setPeople] = useState<Record<string, number | null>>({});
  const [filed, setFiled] = useState<FiledGroup[]>([]);
  const [answered, setAnswered] = useState<Record<string, string>>({});
  const [pins, setPins] = useState<Record<string, Pin>>({});
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [said, setSaid] = useState<Said | null>(null);
  const [note, setNote] = useState<Note | null>(null);
  const [clock, setClock] = useState(0);
  /** Counts what was done here, so a purchase open beside the list is read again. */
  const [round, setRound] = useState(0);
  /** The changes taken back here, so the panel beside the list stops offering their Undo. */
  const [undone, setUndone] = useState<ReadonlySet<number>>(new Set());
  const flying = useRef(new Set<string>());

  const view = useMemo(() => reviewView(data, { filed, answered, pins }), [data, filed, answered, pins]);
  // Where each purchase last waited: a save in the panel can be answered after the page was read without it.
  const spots = useRef(new Map<number, Spot>());
  const standing = useRef(view.standing);
  useEffect(() => {
    for (const [id, spot] of spotsOf(view)) spots.current.set(id, spot);
    standing.current = view.standing;
  }, [view]);

  // Undo gives way to Edit when its 15 minutes are over, also on a page nobody touches.
  const watching = filed.length > 0;
  useEffect(() => {
    if (!watching) return;
    const timer = setInterval(() => setClock(Date.now()), CLOCK_MS);
    return () => clearInterval(timer);
  }, [watching]);
  const canUndo = (group: FiledGroup) => clock < group.until;

  /** One request; null when the same button is already waiting for its answer. */
  const send = async <T extends { error?: string }>(names: string[], call: () => Promise<T | Refused>): Promise<T | Refused | null> => {
    if (names.some((name) => flying.current.has(name))) return null;
    for (const name of names) flying.current.add(name);
    setBusy(new Set(flying.current));
    setSaid(null);
    try {
      const answer = await call();
      if (answer.error === undefined) setRound((before) => before + 1);
      return answer;
    } catch {
      return { error: NO_ANSWER };
    } finally {
      for (const name of names) flying.current.delete(name);
      setBusy(new Set(flying.current));
    }
  };

  const file = async (names: string[], place: Place, parts: Part[], sentence: (filed: number, stores: number) => string) => {
    const items = parts.map(
      ({ rows, categoryId, personId, nextTime }): FileItem => ({
        rowIds: rows.map((row) => row.id),
        categoryId,
        ...(personId === undefined ? {} : { personId }),
        nextTime,
      }),
    );
    const answer = await send(names, () => fileReviewAction({ items }));
    if (answer === null) return null;
    if (answer.error !== undefined) {
      setSaid({ place, text: answer.error, tone: 'error' });
      return null;
    }

    const partOf = new Map(parts.flatMap((part, index) => part.rows.map((row) => [row.id, index] as const)));
    const until = Date.now() + UNDO_FOR_MS;
    const groups = answer.changes
      .map(({ changeId, rowIds }) => ({ changeId, ids: new Set(rowIds), index: partOf.get(rowIds[0] ?? 0) ?? -1 }))
      .sort((a, b) => a.index - b.index)
      .flatMap(({ changeId, ids, index }): FiledGroup[] => {
        const part = parts[index];
        if (part === undefined) return [];
        return [
          {
            changeId,
            key: part.key,
            name: part.name,
            where: place === 'check' ? 'check' : 'ask',
            rows: part.rows
              .filter((row) => ids.has(row.id))
              .map((row) => ({ ...row, categoryId: part.categoryId, ...(part.personId === undefined ? {} : { personId: part.personId }) })),
            categoryId: part.categoryId,
            nextTime: part.nextTime === 'keep' ? null : part.nextTime === 'ask' ? 'ask' : part.categoryId,
            at: answer.at,
            until,
            draft: part.draft,
          },
        ];
      });
    setFiled((before) => [...groups, ...withoutRows(before, [...partOf.keys()])]);
    setAnswered((before) => ({ ...before, ...Object.fromEntries([...partOf.keys()].map((id) => [id, answer.at])) }));
    setDrafts((before) => omit(before, place === 'check' ? parts.map((part) => part.key) : []));
    const late = answer.skipped > 0 ? lateWords(answer.skipped) : null;
    if (late !== null) setSaid({ place, text: late, tone: 'info' });
    setNote({ text: [answer.filed > 0 ? sentence(answer.filed, answer.stores) : null, late].filter(Boolean).join(' '), undo: groups.map((group) => group.changeId) });
    return groups;
  };

  const accept = async () => {
    const lines = view.check.filter((line) => isIncluded(line, drafts[line.key]));
    if (lines.length === 0) return;
    const parts = lines.map((line): Part => {
      const draft = drafts[line.key];
      return {
        key: line.key,
        name: line.name,
        rows: line.rows,
        categoryId: categoryOf(line, draft) as number,
        personId: draft?.personId,
        nextTime: hasStore(line.key) ? (draft?.nextTime ?? 'file') : 'keep',
        draft,
      };
    });
    const from = (stores: number) => (parts.length === 1 ? parts[0]?.name : plural(stores, 'store'));
    const groups = await file(['accept'], 'check', parts, (count, stores) => `Filed ${plural(count, 'purchase')} from ${from(stores)}.`);
    if (groups !== null && groups.length > 0) focusSoon(['undo-all', `undo:${groups[0]?.changeId}`]);
  };

  const pin = (line: AskLine, nextTime = line.nextTime) =>
    setPins((before) => ({ ...before, [line.key]: { name: line.name, usual: line.usual, nextTime, at: data.at } }));

  /** Files purchases of a store that asks. It goes on asking. */
  const fileAsked = async (line: AskLine, rows: ReviewRow[], categoryId: number) => {
    const byPerson = new Map<string, Part>();
    for (const row of rows) {
      const personId = people[row.id];
      const part = byPerson.get(String(personId)) ?? { key: line.key, name: line.name, rows: [], categoryId, personId, nextTime: 'keep' as const };
      part.rows.push(row);
      byPerson.set(String(personId), part);
    }
    const first = rows[0] as ReviewRow;
    pin(line);
    const groups = await file(
      rows.map((row) => `row:${row.id}`),
      `ask:${line.key}`,
      [...byPerson.values()],
      (count) => `Filed ${count === 1 ? money(first.amountCents) : plural(count, 'purchase')} from ${line.name} as ${categoryName(categoryId)}.`,
    );
    if (groups !== null) focusSoon([`undo-row:${first.id}`]);
  };

  const undo = async (groups: readonly FiledGroup[], place: Place) => {
    if (groups.length === 0) return;
    const changeIds = groups.map((group) => group.changeId);
    const answer = await send(
      changeIds.map((id) => `undo:${id}`),
      () => undoReviewAction({ changeIds, withLater: true }),
    );
    if (answer === null) return;
    if (answer.error !== undefined) {
      // The bar at the foot has no other place for it, and is itself read out.
      if (place === 'note') setNote({ text: answer.error, undo: [] });
      else setSaid({ place, text: answer.error, tone: 'error' });
      return;
    }
    const rows = groups.flatMap((group) => group.rows);
    setUndone((before) => new Set([...before, ...changeIds]));
    setFiled((before) => before.filter((group) => !changeIds.includes(group.changeId)));
    setAnswered((before) => omit(before, rows.map((row) => row.id)));
    setDrafts((before) => ({
      ...before,
      ...Object.fromEntries(groups.flatMap((group) => (group.draft === undefined ? [] : [[group.key, group.draft]]))),
    }));
    setNote({ text: rows.length === 1 ? 'Undone. It is back in Review.' : `Undone. ${plural(rows.length, 'purchase')} are back in Review.`, undo: [] });
    const first = groups[0] as FiledGroup;
    focusSoon([first.where === 'check' ? `store:${first.key}` : `row:${first.rows[0]?.id}`]);
  };

  /** The person of purchases already filed. Shown at once, put back if the server says no. */
  const setPerson = async (group: FiledGroup, rows: readonly ReviewRow[], personId: number | null, place: Place) => {
    const was = new Map(rows.map((row) => [row.id, row.personId]));
    const paint = (of: (row: ReviewRow) => number | null) =>
      setFiled((before) =>
        before.map((one) =>
          one.changeId === group.changeId
            ? { ...one, rows: one.rows.map((row) => (was.has(row.id) ? { ...row, personId: of(row) } : row)) }
            : one,
        ),
      );
    paint(() => personId);
    const answer = await send([`person:${rows[0]?.id}`], () => setReviewPersonAction({ rowIds: [...was.keys()], personId }));
    if (answer?.error === undefined) return;
    paint((row) => was.get(row.id) ?? null);
    setSaid({ place, text: answer.error, tone: 'error' });
  };

  const setNext = async (key: string, choice: NextChoice, place: Place, paint: (choice: NextChoice) => void, was: NextChoice) => {
    paint(choice);
    const nextTime = choice === 'ask' ? ({ mode: 'ask' } as const) : ({ mode: 'file', categoryId: choice } as const);
    const answer = await send([`next:${key}`], () => setReviewNextTimeAction({ storeKey: key, nextTime }));
    if (answer?.error === undefined) return;
    paint(was);
    setSaid({ place, text: answer.error, tone: 'error' });
  };

  const setFiledNext = (group: FiledGroup, choice: NextChoice) =>
    setNext(
      group.key,
      choice,
      'filed',
      (next) => setFiled((before) => before.map((one) => (one.key === group.key && one.where === 'check' ? { ...one, nextTime: next } : one))),
      group.nextTime ?? 'ask',
    );

  const setAskNext = (line: AskLine, choice: NextChoice) => setNext(line.key, choice, `ask:${line.key}`, (next) => pin(line, next), line.nextTime);

  /**
   * Something was saved or taken back in the panel beside the list. A filed line says what is true
   * now; a purchase that was waiting and got its answer there becomes a line with Undo like any other.
   */
  const follow = async (rowId: number, saved?: SavedRow, before?: PanelData | null) => {
    const group = standing.current.find((one) => one.rows.some((row) => row.id === rowId));
    let now = saved?.row;
    if (now === undefined) {
      if (group === undefined) return;
      const answer = await loadPanelAction(rowId).catch(() => null);
      if (answer === null) return;
      now = 'row' in answer ? answer.row : null;
    }

    if (now === null || now.waiting) {
      if (group === undefined) return;
      setFiled((all) => withoutRows(all, [rowId]));
      if (now !== null) setAnswered((all) => omit(all, [rowId]));
      if (group.rows.length === 1) setNote((said) => (said?.undo.includes(group.changeId) === true ? null : said));
      return;
    }

    const { categoryId, personId, store } = now;
    const became = now.transfer ? 'a transfer' : now.parts.length > 0 ? 'a split' : now.paysLoan === null ? undefined : `part of ${now.paysLoan}`;
    const next = store === null || store.nextTime.mode === 'unset' ? null : store.nextTime.mode === 'ask' ? 'ask' : store.nextTime.categoryId;
    if (group !== undefined) {
      setFiled((all) =>
        all.map((one) => ({
          ...one,
          rows: one.rows.map((row): FiledRow => (row.id === rowId ? { ...row, categoryId, personId, became } : row)),
          nextTime: store?.key === one.key && next !== null && one.nextTime !== null ? next : one.nextTime,
        })),
      );
      return;
    }

    const changeId = saved?.changeIds[0];
    const spot = spots.current.get(rowId);
    if (saved === undefined || changeId === undefined || spot === undefined || before?.waiting !== true) return;
    const { line } = spot;
    const row: FiledRow = { ...spot.row, categoryId, personId, became };
    if (line.where === 'ask') pin(line, store?.key === line.key ? (next ?? line.nextTime) : line.nextTime);
    setFiled((all) => [
      {
        changeId,
        key: line.key,
        name: line.name,
        where: line.where,
        rows: [row],
        categoryId,
        nextTime: line.where === 'ask' || became !== undefined || store?.key !== line.key ? null : next,
        at: saved.at,
        until: Date.now() + UNDO_FOR_MS,
      },
      ...withoutRows(all, [rowId]),
    ]);
    setAnswered((all) => ({ ...all, [rowId]: saved.at }));
    setNote({ text: `Filed ${money(row.amountCents)} from ${line.name} as ${filedAs([row], categoryName)}.`, undo: [changeId] });
  };

  const edit = useCallback((key: string, change: Draft) => setDrafts((before) => ({ ...before, [key]: { ...before[key], ...change } })), []);

  const editMany = (lines: readonly ReviewLine[], off: boolean) =>
    setDrafts((before) => ({ ...before, ...Object.fromEntries(lines.map((line) => [line.key, { ...before[line.key], off }])) }));

  const setRowPerson = (rowId: number, personId: number | null) => setPeople((before) => ({ ...before, [rowId]: personId }));

  const clearFiled = () => {
    setFiled((before) => before.filter((group) => group.where !== 'check'));
    setNote(null);
    focusSoon([]);
  };

  const clearAsk = (key: string) => {
    setFiled((before) => before.filter((group) => group.where !== 'ask' || group.key !== key));
    setPins((before) => omit(before, [key]));
    setNote(null);
    focusSoon([]);
  };

  return {
    view,
    drafts,
    people,
    busy,
    said,
    note,
    /** What the note can still take back: not what was undone on its own line since. */
    noteUndo: view.standing.filter((group) => note?.undo.includes(group.changeId) === true && canUndo(group)),
    say: (text: string) => setNote({ text, undo: [] }),
    round,
    canUndo,
    accept,
    fileAsked,
    undo,
    setPerson,
    setFiledNext,
    setAskNext,
    setRowPerson,
    follow,
    undone,
    edit,
    editMany,
    clearFiled,
    clearAsk,
  };
}

export type Review = ReturnType<typeof useReview>;

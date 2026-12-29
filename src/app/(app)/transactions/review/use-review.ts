'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReviewRow } from '@/lib/review';
import { money, NO_ANSWER } from '../words';
import type { PanelData, SavedRow } from '../row-types';
// Relative, not `@/`: the client-bundle guard cannot tell a 'use server' file from a database module.
import { loadPanelAction } from '../row-actions';
import { fileReviewAction, setReviewNextTimeAction, setReviewPersonAction, storeAnswersAction, undoReviewAction } from './review-actions';
import { UNDO_FOR_MS, type FileItem, type RecentChange, type Refused, type ReviewData, type ReviewLine } from './types';
import {
  categoryOf,
  filedAs,
  hasStore,
  isIncluded,
  partlyOf,
  personOf,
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
import { lateWords, plural, undoneWords } from './words';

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
  /** Picked for one purchase. An `undefined` in it says the purchase has its own person, whatever is picked for its store. */
  const [people, setPeople] = useState<Record<string, number | null | undefined>>({});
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
  /** Counts what the panel saved, so the stores are asked again what they do next time. */
  const [heard, setHeard] = useState(0);
  const flying = useRef(new Set<string>());

  const view = useMemo(() => reviewView(data, { filed, answered, pins }), [data, filed, answered, pins]);
  const waitingAt = useMemo(() => new Map(spotsOf(view)), [view]);
  // Where each purchase last waited: a save in the panel can be answered after the page was read without it.
  const spots = useRef(new Map<number, Spot>());
  const standing = useRef(view.standing);
  const readAt = useRef(data.at);
  useEffect(() => {
    for (const [id, spot] of waitingAt) spots.current.set(id, spot);
    standing.current = view.standing;
    readAt.current = data.at;
  }, [view, waitingAt, data.at]);

  // One store has one answer for next time, so the server says it for all of its lines after anything here changes one.
  const oneOfEach = new Map(view.standing.filter((group) => hasStore(group.key)).map((group) => [group.key, group.rows[0]?.id]));
  const asked = [...oneOfEach.values()].join(' ');
  const answers = useRef(0);
  useEffect(() => {
    if (asked === '') return;
    const mine = ++answers.current;
    const show = async () => {
      const answer = await storeAnswersAction({ rowIds: asked.split(' ').map(Number) }).catch(() => null);
      if (answer === null || answer.error !== undefined || mine !== answers.current) return;
      const next = new Map(
        standing.current.flatMap((group) =>
          group.rows.flatMap((row): [string, NextChoice | null][] => {
            const said = answer.nextTimes[row.id];
            return said === undefined ? [] : [[group.key, said]];
          }),
        ),
      );
      setFiled((before) => before.map((one) => (next.has(one.key) ? { ...one, nextTime: next.get(one.key) ?? null } : one)));
      setPins((before) =>
        Object.fromEntries(
          Object.entries(before).map(([key, pin]) => [key, next.has(key) ? { ...pin, nextTime: next.get(key) ?? 'ask', at: readAt.current } : pin]),
        ),
      );
    };
    void show();
  }, [asked, round, heard]);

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

  /** Who was picked for a purchase that waits, for it alone or for its store, and is not saved yet. */
  const personFor = (rowId: number): number | null | undefined => {
    if (rowId in people) return people[rowId];
    const key = waitingAt.get(rowId)?.line.key;
    return key === undefined ? undefined : drafts[key]?.personId;
  };
  /** The person a store's line shows: what was picked, over what its purchases have. */
  const personIn = (line: ReviewLine) =>
    personOf(
      line.rows.map((row) => {
        const picked = personFor(row.id);
        return picked === undefined ? row : { ...row, personId: picked };
      }),
    );

  /** One part for each person picked, since purchases of one store can be for different people. */
  const byPerson = (rows: readonly ReviewRow[], part: Omit<Part, 'rows' | 'personId'>): Part[] => {
    const parts = new Map<number | null | undefined, Part>();
    for (const row of rows) {
      const personId = personFor(row.id);
      const same = parts.get(personId);
      if (same === undefined) parts.set(personId, { ...part, rows: [row], personId });
      else same.rows.push(row);
    }
    return [...parts.values()];
  };

  const accept = async () => {
    const lines = view.check.filter((line) => isIncluded(line, drafts[line.key]));
    if (lines.length === 0) return;
    const parts = lines.flatMap((line) => {
      const draft = drafts[line.key];
      return byPerson(line.rows, {
        key: line.key,
        name: line.name,
        categoryId: categoryOf(line, draft) as number,
        nextTime: hasStore(line.key) ? (draft?.nextTime ?? 'file') : 'keep',
        draft,
      });
    });
    const from = (stores: number) => (lines.length === 1 ? lines[0]?.name : plural(stores, 'store'));
    const groups = await file(['accept'], 'check', parts, (count, stores) => `Filed ${plural(count, 'purchase')} from ${from(stores)}.`);
    if (groups !== null && groups.length > 0) focusSoon(['undo-all', `undo:${groups[0]?.changeId}`]);
  };

  const pin = (line: AskLine, nextTime = line.nextTime) =>
    setPins((before) => ({ ...before, [line.key]: { name: line.name, usual: line.usual, nextTime, at: data.at } }));

  /** Files purchases of a store that asks. It goes on asking. */
  const fileAsked = async (line: AskLine, rows: ReviewRow[], categoryId: number) => {
    const first = rows[0] as ReviewRow;
    pin(line);
    const groups = await file(
      rows.map((row) => `row:${row.id}`),
      `ask:${line.key}`,
      byPerson(rows, { key: line.key, name: line.name, categoryId, nextTime: 'keep' }),
      (count) => `Filed ${count === 1 ? money(first.amountCents) : plural(count, 'purchase')} from ${line.name} as ${categoryName(categoryId)}.`,
    );
    if (groups !== null) focusSoon([`undo-row:${first.id}`]);
  };

  /** These changes are undone: their lines go, with every choice that was made on them, and so does any other Undo for them. */
  const takeOff = (changeIds: readonly number[]) => {
    const gone = standing.current.filter((group) => changeIds.includes(group.changeId));
    setUndone((before) => new Set([...before, ...changeIds]));
    setFiled((before) => before.filter((group) => !changeIds.includes(group.changeId)));
    setAnswered((before) => omit(before, gone.flatMap((group) => group.rows.map((row) => row.id))));
    setDrafts((before) => ({
      ...before,
      ...Object.fromEntries(gone.flatMap((group) => (group.draft === undefined ? [] : [[group.key, group.draft]]))),
    }));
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
    takeOff(answer.undone);
    setNote({ text: undoneWords(answer.undone.length - changeIds.length, answer.back), undo: [] });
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

  /** A change taken back in the list of changes. A line it had only changed says again what it was before. */
  const undoneInChanges = (changeIds: readonly number[], change: RecentChange) => {
    takeOff(changeIds);
    setRound((before) => before + 1);
    const still = standing.current.filter((group) => !changeIds.includes(group.changeId)).flatMap((group) => group.rows);
    for (const row of still) if (change.rowIds.includes(row.id)) void follow(row.id);
  };

  const setNext = async <T extends NextChoice | null>(key: string, choice: NextChoice, place: Place, paint: (choice: NextChoice | T) => void, was: T) => {
    // An answer still on its way was asked before this one was given.
    answers.current++;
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
      (next) => setFiled((before) => before.map((one) => (one.key === group.key ? { ...one, nextTime: next } : one))),
      group.nextTime,
    );

  const setAskNext = (line: AskLine, choice: NextChoice) => setNext(line.key, choice, `ask:${line.key}`, (next) => pin(line, next), line.nextTime);

  /**
   * Something was saved or taken back in the panel beside the list. A filed line says what is true
   * now; a purchase that was waiting and got its answer there becomes a line with Undo like any other.
   */
  const follow = async (rowId: number, saved?: SavedRow, before?: PanelData | null) => {
    setHeard((count) => count + 1);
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
    const partly = now.partly ?? undefined;
    const became = now.transfer
      ? 'a transfer'
      : now.divided && partly === undefined
        ? 'a split'
        : now.paysLoan === null
          ? undefined
          : `part of ${now.paysLoan}`;
    const next = store === null || store.nextTime.mode === 'unset' ? null : store.nextTime.mode === 'ask' ? 'ask' : store.nextTime.categoryId;
    if (group !== undefined) {
      setFiled((all) =>
        all.map((one) => ({
          ...one,
          rows: one.rows.map((row): FiledRow => (row.id === rowId ? { ...row, categoryId, personId, became, partly } : row)),
        })),
      );
      return;
    }

    const changeId = saved?.changeIds[0];
    const spot = spots.current.get(rowId);
    if (saved === undefined || changeId === undefined || spot === undefined || before?.waiting !== true) return;
    const { line } = spot;
    const row: FiledRow = { ...spot.row, categoryId, personId, became, partly };
    if (line.where === 'ask') pin(line, store?.key === line.key ? (next ?? line.nextTime) : line.nextTime);
    setFiled((all) => [
      {
        changeId,
        key: line.key,
        name: line.name,
        where: line.where,
        rows: [row],
        nextTime: next,
        at: saved.at,
        until: Date.now() + UNDO_FOR_MS,
      },
      ...withoutRows(all, [rowId]),
    ]);
    setAnswered((all) => ({ ...all, [rowId]: saved.at }));
    const as = `${partlyOf([row]) === null ? '' : `${partly}, rest `}${filedAs([row], categoryName)}`;
    setNote({ text: `Filed ${money(row.amountCents)} from ${line.name} as ${as}.`, undo: [changeId] });
  };

  const edit = useCallback((key: string, change: Draft) => {
    setDrafts((before) => ({ ...before, [key]: { ...before[key], ...change } }));
    // Picked for the whole store, it is for every purchase of it, one with a person of its own included.
    if (change.personId !== undefined) setPeople((before) => omit(before, [...spots.current].flatMap(([id, spot]) => (spot.line.key === key ? [id] : []))));
  }, []);

  const editMany = (lines: readonly ReviewLine[], off: boolean) =>
    setDrafts((before) => ({ ...before, ...Object.fromEntries(lines.map((line) => [line.key, { ...before[line.key], off }])) }));

  const setRowPerson = (rowId: number, personId: number | null | undefined) => setPeople((before) => ({ ...before, [rowId]: personId }));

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
    personFor,
    personIn,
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
    undoneInChanges,
    edit,
    editMany,
    clearFiled,
    clearAsk,
  };
}

export type Review = ReturnType<typeof useReview>;

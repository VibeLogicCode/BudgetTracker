'use client';

import Link from 'next/link';
import { useEffect, useRef, useState, useTransition } from 'react';
import { AUTO_SAVE_THROW_ERROR } from '@/components/ui/AutoSave';
import { BottomNote } from '@/components/ui/BottomNote';
import { buttonClass } from '@/components/ui/Button';
import type { TodoLine } from '@/lib/home-todo';
import { markBillPaidAction, undoBillPaidAction } from '../bills/pay-actions';
import { balanceCheckedAction, dismissInsightAction, restoreInsightAction, undoBalanceCheckedAction } from './actions';

interface Answer {
  error?: string;
  message?: string;
}
type Act = (previous: Answer, formData: FormData) => Promise<Answer>;
type ActLine = TodoLine & { action: Extract<TodoLine['action'], { act: string }> };

/** What each button does, how to take it back, and the field that names the thing. */
const ACTS: Record<ActLine['action']['act'], { run: Act; undo: Act; field: string }> = {
  'mark-paid': { run: markBillPaidAction, undo: undoBillPaidAction, field: 'installmentId' },
  dismiss: { run: dismissInsightAction, undo: restoreInsightAction, field: 'key' },
  'balance-checked': { run: balanceCheckedAction, undo: undoBalanceCheckedAction, field: 'itemId' },
};

const SHOWN_MS = 8000;

async function post(act: Act, fields: Record<string, string>): Promise<Answer> {
  const formData = new FormData();
  for (const [name, value] of Object.entries(fields)) formData.set(name, value);
  try {
    return await act({}, formData);
  } catch {
    return { error: AUTO_SAVE_THROW_ERROR };
  }
}

/**
 * Home's To do. A line that is dealt with leaves at once and its Undo waits at the foot of the page;
 * the server then sends the list again, with whatever comes next.
 */
export function TodoList({ lines, today }: { lines: TodoLine[]; today: string }) {
  const [gone, setGone] = useState<ReadonlySet<string>>(new Set());
  const [said, setSaid] = useState<{ line: string; undo?: ActLine } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [, start] = useTransition();
  const list = useRef<HTMLDivElement>(null);
  const focusAt = useRef<number | null>(null);
  const shown = lines.filter((line) => !gone.has(line.id));

  // The button that was pressed is gone, so focus goes to what took its place.
  useEffect(() => {
    const at = focusAt.current;
    if (at === null) return;
    focusAt.current = null;
    const rows = list.current?.querySelectorAll('li') ?? [];
    (rows[Math.min(at, rows.length - 1)]?.querySelector<HTMLElement>('a, button') ?? list.current)?.focus();
  }, [gone]);

  // Once the server's own list has let a line go, it may bring it back later: the bill was unmarked.
  useEffect(() => {
    setGone((current) => {
      const still = [...current].filter((id) => lines.some((line) => line.id === id));
      return still.length === current.size ? current : new Set(still);
    });
  }, [lines]);

  // A line that offers an Undo waits for it; the others leave by themselves.
  useEffect(() => {
    if (said === null || said.undo !== undefined) return;
    const timer = setTimeout(() => setSaid(null), SHOWN_MS);
    return () => clearTimeout(timer);
  }, [said]);

  const act = (line: ActLine, index: number) => {
    const { run, field } = ACTS[line.action.act];
    setBusy(line.id);
    start(async () => {
      const answer = await post(run, { [field]: line.action.key, ...(line.action.act === 'mark-paid' ? { paidOn: today } : {}) });
      setBusy(null);
      if (answer.error !== undefined) {
        setSaid({ line: answer.error });
        return;
      }
      focusAt.current = index;
      setGone((current) => new Set(current).add(line.id));
      setSaid({ line: answer.message ?? 'Done.', undo: line });
    });
  };

  const undo = (line: ActLine) => {
    const { undo: back, field } = ACTS[line.action.act];
    start(async () => {
      const answer = await post(back, { [field]: line.action.key });
      if (answer.error === undefined) {
        setGone((current) => {
          const next = new Set(current);
          next.delete(line.id);
          return next;
        });
      }
      setSaid({ line: answer.error ?? answer.message ?? 'Undone.' });
    });
  };

  return (
    <>
      <div ref={list} tabIndex={-1} className="border-y border-line focus:outline-none">
        {shown.length === 0 ? (
          <p className="py-3.5 text-md text-muted">Nothing needs you</p>
        ) : (
          <ul>
            {shown.map((line, index) => (
              <li key={line.id} className="flex min-h-14 items-center gap-3.5 border-t border-line py-2.5 first:border-t-0">
                <span className="min-w-0 flex-1">
                  <b className="block font-semibold break-words text-ink">{line.text}</b>
                  {line.sub === null ? null : <span className="block text-sm break-words text-muted">{line.sub}</span>}
                </span>
                <span className="flex shrink-0 flex-wrap justify-end gap-2 max-sm:flex-col">
                  <LineButton line={line} first={index === 0} busy={busy === line.id} onAct={(acting) => act(acting, index)} />
                  {line.link === undefined ? null : (
                    <Link href={line.link.href} aria-label={`${line.link.label}: ${line.text}`} className={buttonClass('secondary', 'sm', 'shrink-0')}>
                      {line.link.label}
                    </Link>
                  )}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
      <BottomNote action={said?.undo === undefined ? undefined : { label: 'Undo', onSelect: () => undo(said.undo as ActLine) }}>
        {said?.line ?? null}
      </BottomNote>
    </>
  );
}

const isAct = (line: TodoLine): line is ActLine => 'act' in line.action;

function LineButton({ line, first, busy, onAct }: { line: TodoLine; first: boolean; busy: boolean; onAct: (line: ActLine) => void }) {
  // One filled button on the page: Review, or the next step of a new household.
  const filled = first && (line.kind === 'review' || line.kind === 'setup');
  const look = buttonClass(filled ? 'primary' : 'secondary', 'sm', 'shrink-0');
  // The words repeat down the list, so each button also names its line.
  const name = `${line.action.label}: ${line.text}`;
  if (!isAct(line)) {
    return (
      <Link href={(line.action as { href: string }).href} aria-label={name} className={look}>
        {line.action.label}
      </Link>
    );
  }
  return (
    <button type="button" disabled={busy} aria-label={name} onClick={() => onAct(line)} className={look}>
      {busy ? 'Working…' : line.action.label}
    </button>
  );
}

'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BottomNote } from '@/components/ui/BottomNote';
import { buttonClass } from '@/components/ui/Button';
import { EmptyState } from '@/components/ui/EmptyState';
import type { CategoryLike } from '@/lib/category-order';
import { PLACES } from '@/lib/places';
import type { Named } from '../row-types';
import { TransactionPanel } from '../transaction-panel';
import { AskBlock } from './ask-block';
import { CheckList } from './check-list';
import { DecideRows } from './decide-rows';
import { FiledNote } from './filed-note';
import { categoryChoices, personChoices } from './parts';
import { RecentChanges } from './recent-changes';
import type { ReviewData } from './types';
import { useDecide } from './use-decide';
import { useReview } from './use-review';

/**
 * Everything waiting for a person. Choices are drafts until one Accept; what was filed stays in
 * view with its Undo, so nothing here asks "are you sure".
 */
export function ReviewTab({ data, people, categories }: { data: ReviewData; people: Named[]; categories: CategoryLike[] }) {
  const { root, focusSoon, forget } = useFocusSoon();
  const names = useMemo(() => new Map(categories.map((category) => [category.id, category.name])), [categories]);
  const nameOf = useCallback((id: number) => names.get(id) ?? 'No category', [names]);
  const categoryOptions = useMemo(() => categoryChoices(categories), [categories]);
  const personOptions = useMemo(() => personChoices(people), [people]);

  const review = useReview(data, nameOf, focusSoon);
  const decide = useDecide(data, review.say, focusSoon);
  const [openId, setOpenId] = useState<number | null>(null);
  const [changesOpen, setChangesOpen] = useState(false);

  const { check, ask } = review.view;
  const { note, noteUndo } = review;
  /** An answer given in the panel took its button away from the list; the keyboard goes on at the new line. */
  const closePanel = () => {
    const line = review.view.filed.find((group) => group.rows.some((row) => row.id === openId));
    if (line !== undefined && review.canUndo(line)) focusSoon([`undo:${line.changeId}`, 'undo-all']);
    setOpenId(null);
  };
  const left = check.length + ask.filter((line) => line.waiting.length > 0).length + decide.left;

  return (
    <>
      <div className="detail-split">
        <div
          ref={root}
          tabIndex={-1}
          role="group"
          aria-label="Review"
          onKeyDownCapture={forget}
          onPointerDownCapture={forget}
          className="flex min-w-0 flex-col gap-6 outline-none"
        >
          {/* Said once: here on a wide screen, by the note itself on a phone. */}
          <p role="status" className="sr-only max-sm:hidden">
            {note?.text}
          </p>
          <FiledNote review={review} people={personOptions} nameOf={nameOf} today={data.today} onOpen={setOpenId} />
          <DecideRows decide={decide} today={data.today} />
          {check.length > 0 ? (
            <CheckList
              lines={check}
              drafts={review.drafts}
              personIn={review.personIn}
              categories={categoryOptions}
              people={personOptions}
              nameOf={nameOf}
              today={data.today}
              busy={review.busy.has('accept')}
              said={review.said?.place === 'check' ? review.said : null}
              onEdit={review.edit}
              onTickAll={review.editMany}
              onAccept={() => void review.accept()}
              onOpen={setOpenId}
            />
          ) : null}
          {ask.length > 0 ? (
            <section aria-labelledby="review-ask" className="flex flex-col gap-3.5">
              <header>
                <h2 id="review-ask" className="text-lg font-semibold text-ink">
                  Pick one by one
                </h2>
                <p className="mt-0.5 text-sm text-muted">These stores sell a bit of everything, so each purchase asks.</p>
              </header>
              {ask.map((line) => (
                <div key={line.key} className="@container">
                  <AskBlock
                    line={line}
                    review={review}
                    categories={categoryOptions}
                    people={personOptions}
                    nameOf={nameOf}
                    today={data.today}
                    onOpen={setOpenId}
                  />
                </div>
              ))}
            </section>
          ) : null}
          {left === 0 ? (
            <EmptyState
              title="All caught up"
              action={
                <Link href={PLACES.all.href} className={buttonClass('secondary')}>
                  See all transactions
                </Link>
              }
            >
              New stores and stores that ask will show up here after your next import.
            </EmptyState>
          ) : null}
          <button type="button" onClick={() => setChangesOpen(true)} className={buttonClass('text', 'sm', '-ml-2 self-start')}>
            See changes
          </button>
        </div>

        {openId === null ? null : (
          <TransactionPanel
            rowId={openId}
            version={review.round}
            undone={review.undone}
            person={review.personFor(openId)}
            onPerson={(personId) => review.setRowPerson(openId, personId)}
            onClose={closePanel}
            onChanged={(saved, before) => void review.follow(openId, saved, before)}
          />
        )}
      </div>
      {changesOpen ? (
        <RecentChanges
          onClose={() => setChangesOpen(false)}
          onUndone={review.undoneInChanges}
          onOpen={(rowId) => {
            setChangesOpen(false);
            setOpenId(rowId);
          }}
        />
      ) : null}
      <div className="sm:hidden">
        <BottomNote action={noteUndo.length > 0 ? { label: 'Undo', onSelect: () => void review.undo(noteUndo, 'note') } : undefined}>
          {note?.text ?? null}
        </BottomNote>
      </div>
    </>
  );
}

/**
 * Sends the focus somewhere once it is on the page: the button that was pressed is usually gone, and
 * what replaces it may only arrive with the next read. Moving on by hand calls it off.
 */
function useFocusSoon() {
  const root = useRef<HTMLDivElement | null>(null);
  const wanted = useRef<string[] | null>(null);
  const [, setAsked] = useState(0);

  const focusSoon = useCallback((targets: string[]) => {
    wanted.current = targets;
    setAsked((count) => count + 1);
  }, []);
  const forget = useCallback(() => {
    wanted.current = null;
  }, []);

  useEffect(() => {
    if (wanted.current === null || root.current === null) return;
    const all = [...root.current.querySelectorAll<HTMLElement>('[data-focus]')];
    for (const name of wanted.current) {
      const target = all.find((element) => element.dataset.focus === name);
      if (target === undefined) continue;
      wanted.current = null;
      target.focus();
      return;
    }
    if (document.activeElement === null || document.activeElement === document.body) root.current.focus({ preventScroll: true });
  });

  return { root, focusSoon, forget };
}

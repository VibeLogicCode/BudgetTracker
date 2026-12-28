'use client';

import { useId, useState, type ReactNode } from 'react';
import { AutoSaveSelect, type AutoSaveResult } from '@/components/ui/AutoSave';
import { buttonClass } from '@/components/ui/Button';
import { DisclosureSummary } from '@/components/ui/Disclosure';
import { Money } from '@/components/ui/Money';
import { selectClass } from '@/components/ui/form';
import { dayLabel } from '@/lib/dates';
import { originLabel, type DuplicateCandidate } from '@/lib/import/origin';
import type { RowErrorReason } from '@/lib/import/parse';
import type { CardValueSummary, PreviewResult, PreviewRow, PreviewSetAsideRow } from '@/lib/import/preview';
import { formatCents } from '@/lib/money';
import { setCardPersonAction } from './actions';
import { count, type ImportFile, type PersonOption, type RowChoice } from './files';

const FIRST_ROWS = 10;

/** One file opened up: what needs a decision first, then every row as it was read. */
export function FileDetails({
  file,
  formatName,
  people,
  onPatch,
  onRemove,
}: {
  file: ImportFile;
  formatName: string | null;
  people: PersonOption[];
  onPatch: (change: Partial<ImportFile>) => void;
  onRemove: () => void;
}) {
  const { preview } = file;

  function choose(key: string, choice: RowChoice | null) {
    const choices = Object.fromEntries(Object.entries(file.choices).filter(([other]) => other !== key));
    onPatch({ choices: choice === null ? choices : { ...choices, [key]: choice } });
  }

  function assigned(value: string, userId: number | null, userName: string | null) {
    if (preview?.cardValues === undefined) return;
    onPatch({
      preview: {
        ...preview,
        cardValues: preview.cardValues.map((card) => (card.value === value ? { ...card, assignedUserId: userId, assignedUserName: userName } : card)),
      },
    });
  }

  return (
    <div className="flex min-w-0 flex-col gap-6 pb-2 sm:pl-5.5">
      {file.guessed && formatName !== null ? <p className="text-sm text-ink">{`Read as ${formatName}. Check the rows before you import.`}</p> : null}
      {preview === null ? null : (
        <>
          {preview.setAside.length === 0 ? null : (
            <Part title="May already be here">
              {preview.setAside.map((row) => (
                <SetAsideRow key={row.key} row={row} choice={file.choices[row.key]} onChoose={(choice) => choose(row.key, choice)} />
              ))}
            </Part>
          )}
          {preview.cardValues === undefined || preview.cardValues.length === 0 ? null : (
            <Part title="Who uses these cards">
              {preview.cardValues.map((card) => (
                <CardRow key={card.value} accountId={preview.accountId} card={card} people={people} onSaved={assigned} />
              ))}
            </Part>
          )}
          <Rows preview={preview} />
          {preview.errors.length === 0 ? null : (
            <details className="group/disclosure text-sm">
              <DisclosureSummary>{`${preview.errorCount} could not be read`}</DisclosureSummary>
              <ul className="mt-2 flex flex-col gap-1.5 text-muted">
                {preview.errors.map((bad) => (
                  <li key={bad.rowIndex} className="break-words">
                    {`Line ${bad.rowIndex + 1}: ${unreadable(bad.reason)}. ${bad.cells.join(' | ')}`}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </>
      )}
      <button type="button" onClick={onRemove} className={buttonClass('secondary', 'sm', 'min-h-11 self-start sm:min-h-0')}>
        Leave this file out
      </button>
    </div>
  );
}

function Part({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="min-w-0">
      <h3 id={id} className="pb-1.5 font-bold text-ink">
        {title}
      </h3>
      <ul className="border-y border-line">{children}</ul>
    </section>
  );
}

const LINE = 'border-t border-line py-2 first:border-t-0';

/** `Looks like MAPLE GROCER −$42.17 on Mar 9, added by hand, Alex`. */
function candidateLine(candidate: DuplicateCandidate, date: string): string {
  const person = candidate.personName === null ? '' : `, ${candidate.personName}`;
  return `Looks like ${candidate.description} ${formatCents(candidate.amountCents).replace('-', '−')} on ${dayLabel(candidate.date, date)}, ${originLabel(candidate.origin)}${person}`;
}

const WHY: Record<Exclude<PreviewSetAsideRow['kind'], 'possible_duplicate'>, string> = {
  deleted_before: 'Deleted after an earlier import',
  left_out_before: 'Left out of an earlier import',
  waiting: 'Already waiting in Review from an earlier import',
};

function SetAsideRow({ row, choice, onChoose }: { row: PreviewSetAsideRow; choice: RowChoice | undefined; onChoose: (choice: RowChoice | null) => void }) {
  const possible = row.kind === 'possible_duplicate';
  return (
    <li className={`${LINE} flex flex-wrap items-center gap-x-4 gap-y-2 text-sm`}>
      <div className="min-w-0 flex-1 basis-60">
        <p className="flex gap-3">
          <span className="min-w-0 flex-1 truncate font-medium text-ink" title={row.rawDescription}>
            {row.rawDescription}
          </span>
          <Money cents={row.amountCents} />
        </p>
        <p className="text-muted">{dayLabel(row.date, row.date)}</p>
        {row.kind === 'possible_duplicate' ? (
          row.candidates.map((candidate) => (
            <p key={candidate.id} className="text-muted">
              {candidateLine(candidate, row.date)}
            </p>
          ))
        ) : (
          <p className="text-muted">{WHY[row.kind]}</p>
        )}
      </div>
      {row.decidable ? (
        <select
          aria-label={`What to do with ${row.rawDescription} on ${dayLabel(row.date, row.date)}`}
          className={`${selectClass} w-full sm:w-44`}
          value={choice ?? (possible ? '' : 'skip')}
          onChange={(event) => {
            const value = event.target.value;
            onChoose(value === 'import' ? 'import' : value === 'skip' && possible ? 'skip' : null);
          }}
        >
          {possible ? <option value="">Decide in Review</option> : null}
          <option value="skip">Leave it out</option>
          <option value="import">Add it</option>
        </select>
      ) : null}
    </li>
  );
}

function CardRow({
  accountId,
  card,
  people,
  onSaved,
}: {
  accountId: number;
  card: CardValueSummary;
  people: PersonOption[];
  onSaved: (value: string, userId: number | null, userName: string | null) => void;
}) {
  // Somebody deactivated since stays in the list, or their card would read as nobody's.
  const options =
    card.assignedUserId !== null && !people.some((person) => person.id === card.assignedUserId)
      ? [...people, { id: card.assignedUserId, name: `${card.assignedUserName ?? 'Somebody'} (deactivated)` }]
      : people;

  async function save(form: FormData): Promise<AutoSaveResult> {
    const result = await setCardPersonAction({}, form);
    if (!result.error) {
      const value = form.get('person');
      const userId = value === null || value === '' ? null : Number(value);
      const name = userId === card.assignedUserId ? card.assignedUserName : (people.find((person) => person.id === userId)?.name ?? null);
      onSaved(card.value, userId, name);
    }
    return result;
  }

  return (
    <li className={`${LINE} flex flex-wrap items-center gap-x-4 gap-y-2 text-sm`}>
      <div className="min-w-0 flex-1 basis-40">
        <p className="truncate font-medium text-ink" title={card.value}>
          {card.value}
        </p>
        <p className="text-muted">{count(card.rowCount, 'transaction', 'transactions')}</p>
      </div>
      <AutoSaveSelect
        name="person"
        defaultValue={card.assignedUserId === null ? '' : String(card.assignedUserId)}
        options={[{ value: '', label: 'Nobody in particular' }, ...options.map((person) => ({ value: String(person.id), label: person.name }))]}
        fields={{ accountId: String(accountId), cardValue: card.value }}
        action={save}
        ariaLabel={`Who uses ${card.value}`}
        className={`${selectClass} w-full sm:w-52`}
      />
    </li>
  );
}

function rowNote(row: PreviewRow): string {
  if (row.isDuplicate) return 'Already here';
  if (row.setAsideKind === 'possible_duplicate') return 'May already be here';
  if (row.setAsideKind !== null) return 'Left out before';
  if (row.isTransfer) return 'Transfer between our accounts';
  return row.predictedCategoryName ?? 'No category';
}

function Rows({ preview }: { preview: PreviewResult }) {
  const [all, setAll] = useState(false);
  if (preview.rows.length === 0) return null;
  const shown = all ? preview.rows : preview.rows.slice(0, FIRST_ROWS);
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <Part title="What is in it">
        {shown.map((row) => (
          <li key={`${row.rowIndex}-${row.dedupHash}`} className={`${LINE} flex items-baseline gap-3 text-sm`}>
            <span className="tabnum w-20 shrink-0 text-muted">{dayLabel(row.date, preview.rows[0].date)}</span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-ink" title={row.rawDescription}>
                {row.rawDescription}
              </span>
              <span className="block truncate text-muted">{rowNote(row)}</span>
            </span>
            <Money cents={row.amountCents} />
          </li>
        ))}
      </Part>
      {!all && preview.rows.length > FIRST_ROWS ? (
        <button type="button" onClick={() => setAll(true)} className={buttonClass('text', 'sm', 'min-h-11 self-start sm:min-h-0')}>
          {preview.truncated ? `Show the first ${preview.rows.length}` : `Show all ${preview.rows.length}`}
        </button>
      ) : null}
    </div>
  );
}

const UNREADABLE: Partial<Record<RowErrorReason, string>> = {
  'unparseable date': 'the date could not be read',
  'missing description': 'there is no description',
  'unparseable amount': 'the amount could not be read',
  'missing amount': 'there is no amount',
  'ambiguous amount': 'there is an amount both in and out',
  'malformed row': 'the line is broken',
  'cell too long': 'one of the columns is too long',
  'statement ended mid-transaction': 'the file ends in the middle of it',
};

function unreadable(reason: RowErrorReason): string {
  return UNREADABLE[reason] ?? 'the bank listed it twice';
}

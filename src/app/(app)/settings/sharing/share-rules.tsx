'use client';

import { useState } from 'react';
import { buttonClass } from '@/components/ui/Button';
import { Field, selectClass } from '@/components/ui/form';
import type { RulesExportRow } from '@/lib/packs';
import { PLACES } from '@/lib/places';
import { Section } from '../parts';
import { FileChooser, PickList, SaveFileLink, useSharedFile } from './shared-file';

interface NamedRule {
  pattern: string;
  reason?: string;
}

interface RulesPreview {
  totalRules: number;
  newRules: number;
  unchanged: number;
  /** Rules this app will not take, each with its reason. */
  skipped: NamedRule[];
  /** Rules this household already has and turned off. They stay off. */
  inert: NamedRule[];
  conflicts: {
    pattern: string;
    matchType: string;
    existingCategory: string | null;
    incomingCategory: string | null;
    existingRenameTo?: string | null;
    incomingRenameTo?: string | null;
  }[];
  newCategories: string[];
  /** Spending filed into an archived category shows in no report, so it is said before the click. */
  archivedCategories: string[];
}

const rules = (n: number) => `${n} rule${n === 1 ? '' : 's'}`;

/** The names the server gave under `key`; anything unexpected reads as none. */
function namesUnder(answer: Record<string, unknown>, key: string): string[] {
  const list = answer[key];
  if (!Array.isArray(list)) return [];
  return list
    .map((entry) => (entry !== null && typeof entry === 'object' ? (entry as { pattern?: unknown }).pattern : null))
    .filter((pattern): pattern is string => typeof pattern === 'string');
}

function describeResult(answer: Record<string, unknown>): string {
  const count = (key: string) => Number(answer[key] ?? 0);
  const skipped = namesUnder(answer, 'rulesSkippedDetail');
  const off = namesUnder(answer, 'rulesInertDetail');
  return [
    `Added ${rules(count('rulesAdded'))}.`,
    count('rulesOverwritten') > 0 ? `Changed ${count('rulesOverwritten')} to theirs.` : null,
    count('rulesKept') > 0 ? `Kept ${count('rulesKept')} of yours.` : null,
    count('categoriesCreated') > 0
      ? `Made ${count('categoriesCreated')} new ${count('categoriesCreated') === 1 ? 'category' : 'categories'}.`
      : null,
    skipped.length > 0 ? `Left out: ${skipped.join(', ')}.` : null,
    off.length > 0 ? `Turned off here, and still off: ${off.join(', ')}.` : null,
  ]
    .filter((part) => part !== null)
    .join(' ');
}

function whatItDoes(row: RulesExportRow): string {
  const does =
    row.ruleKind === 'transfer'
      ? 'counts as a transfer'
      : row.ruleKind === 'rename'
        ? `shows as “${row.renameTo ?? ''}”`
        : `files as ${row.categoryLabel ?? 'nothing yet'}`;
  return row.disabled ? `${does}. Turned off, so it is left out` : does;
}

export function ShareRules({ rows }: { rows: RulesExportRow[] }) {
  // Both off until asked for: this text can name a person, which a store and a category cannot.
  const [withTransfers, setWithTransfers] = useState(false);
  const [withNames, setWithNames] = useState(false);
  const [left, setLeft] = useState<number[]>([]);
  const [onConflict, setOnConflict] = useState<'keep' | 'overwrite'>('keep');
  const incoming = useSharedFile<RulesPreview>('/api/packs/rules/import');
  const { preview } = incoming;

  const shown = rows.filter((row) =>
    row.ruleKind === 'transfer' ? withTransfers : row.ruleKind === 'rename' ? withNames : true,
  );
  const going = shown.filter((row) => !row.disabled && !left.includes(row.ruleId)).length;
  const href = `/api/packs/rules/export?includeTransfers=${withTransfers ? '1' : '0'}&includeRenames=${withNames ? '1' : '0'}&exclude=${left.join(',')}`;
  const toggle = (id: number) => setLeft((now) => (now.includes(id) ? now.filter((other) => other !== id) : [...now, id]));

  return (
    <Section title={PLACES.rules.label} description="Only store names and category names. Untick what you would rather keep to yourself.">
      <div className="flex flex-col">
        <label className="flex min-h-11 items-center gap-2.5">
          <input type="checkbox" checked={withTransfers} onChange={(event) => setWithTransfers(event.target.checked)} />
          Include transfers. They can hold people’s names
        </label>
        <label className="flex min-h-11 items-center gap-2.5">
          <input type="checkbox" checked={withNames} onChange={(event) => setWithNames(event.target.checked)} />
          Include names you gave to stores. They can hold people’s names too
        </label>
      </div>
      {shown.length > 0 ? (
        <PickList
          items={shown.map((row) => ({ id: row.ruleId, name: row.pattern, detail: whatItDoes(row), off: row.disabled }))}
          isPicked={(id) => !left.includes(id)}
          onToggle={toggle}
        />
      ) : (
        <p className="text-muted">There are no rules to share yet.</p>
      )}
      <SaveFileLink href={href} count={going}>
        Save {rules(going)} to a file
      </SaveFileLink>

      <FileChooser
        label="Bring in a rules file"
        busy={incoming.busy}
        error={incoming.error}
        notice={incoming.notice}
        onChoose={(file) => void incoming.choose(file)}
      />
      {preview ? (
        <div className="flex flex-col items-start gap-3 rounded-lg bg-surface-2 p-4 wrap-anywhere">
          <p>
            {rules(preview.totalRules)} in the file: {preview.newRules} new, {preview.unchanged} the same as yours,{' '}
            {preview.conflicts.length} that differ from yours.
          </p>
          {preview.skipped.length > 0 ? (
            <div>
              <p>These are left out:</p>
              <ul className="list-disc pl-5">
                {preview.skipped.map((rule, index) => (
                  <li key={index}>
                    {rule.pattern}. {rule.reason}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {preview.inert.length > 0 ? (
            <p>You turned these off, and they stay off: {preview.inert.map((rule) => rule.pattern).join(', ')}.</p>
          ) : null}
          {preview.newCategories.length > 0 ? <p>New categories: {preview.newCategories.join(', ')}.</p> : null}
          {preview.archivedCategories.length > 0 ? (
            <p>
              Some rules file into categories you archived: {preview.archivedCategories.join(', ')}. That spending shows in no report
              until you bring {preview.archivedCategories.length === 1 ? 'it' : 'them'} back.
            </p>
          ) : null}
          {preview.conflicts.length > 0 ? (
            <>
              <ul className="list-disc pl-5">
                {preview.conflicts.map((rule) => {
                  const named = rule.existingRenameTo !== undefined || rule.incomingRenameTo !== undefined;
                  const mine = named ? rule.existingRenameTo : rule.existingCategory;
                  const theirs = named ? rule.incomingRenameTo : rule.incomingCategory;
                  return (
                    <li key={`${rule.pattern}-${rule.matchType}`}>
                      {rule.pattern}: yours says {mine ?? 'nothing'}, theirs says {theirs ?? 'nothing'}
                    </li>
                  );
                })}
              </ul>
              <Field label="Where they differ">
                <select
                  value={onConflict}
                  onChange={(event) => setOnConflict(event.target.value as 'keep' | 'overwrite')}
                  className={selectClass}
                >
                  <option value="keep">Keep mine</option>
                  <option value="overwrite">Use theirs</option>
                </select>
              </Field>
            </>
          ) : null}
          <button
            type="button"
            disabled={incoming.busy}
            className={buttonClass('primary')}
            onClick={() => void incoming.add({ onConflict }, describeResult)}
          >
            Add these rules
          </button>
        </div>
      ) : null}
    </Section>
  );
}

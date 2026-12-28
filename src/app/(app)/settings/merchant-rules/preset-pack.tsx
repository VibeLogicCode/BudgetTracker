'use client';

import { useState, type ReactNode } from 'react';
import { ActionMenu } from '@/components/ui/ActionMenu';
import { buttonClass } from '@/components/ui/Button';
import type { CanadianPackInstallPreview, CanadianPackRemovalPreview, CanadianPackState, CanadianPackUpdateDiff } from '@/lib/canadian-pack';
import { Row, Rows, RowText } from '../parts';
import { FormDialog } from '../row-actions';
import { applyCanadianPackUpdateAction, installCanadianPackAction, removeCanadianPackAction } from './preset-actions';

export interface PresetPack {
  state: CanadianPackState;
  install: CanadianPackInstallPreview | null;
  removal: CanadianPackRemovalPreview | null;
  update: CanadianPackUpdateDiff | null;
}

const rulesWord = (count: number) => `${count} ${count === 1 ? 'rule' : 'rules'}`;

/** The rules this version ships for common Canadian stores: add them, bring them up to date, or remove them all. */
export function PresetPackRow({ pack, onDone }: { pack: PresetPack; onDone: (message: string) => void }) {
  const { state, install, removal, update } = pack;
  const [open, setOpen] = useState<'install' | 'update' | 'remove' | null>(null);
  const close = () => setOpen(null);

  return (
    <>
      <Rows label="Preset pack">
        <Row wrap>
          <RowText
            title="Common Canadian stores"
            detail={state.installed ? `${state.presentCount} of ${rulesWord(state.totalCount)} · version ${state.installedVersion}` : `${rulesWord(state.totalCount)}, not added yet`}
          />
          {install === null ? null : (
            <button type="button" className={buttonClass('secondary')} onClick={() => setOpen('install')}>
              Add…
            </button>
          )}
          {update === null ? null : (
            <button type="button" className={buttonClass('secondary')} onClick={() => setOpen('update')}>
              Update to version {update.toVersion}…
            </button>
          )}
          {removal === null ? null : (
            <ActionMenu label="More" subject="common Canadian stores" items={[{ label: 'Remove all…', danger: true, onSelect: () => setOpen('remove') }]} />
          )}
        </Row>
      </Rows>

      {open === 'install' && install !== null ? (
        <FormDialog dialogId="install-pack" title="Add the preset rules" action={installCanadianPackAction} submitLabel="Add" onClose={close} onDone={onDone}>
          <p>
            Adds {install.wouldWrite} of {rulesWord(install.totalRules)}: {install.categoryRules} give a category, {install.renameRules} give a cleaner name.
            {install.alreadyPresent > 0 ? ` The ${install.alreadyPresent} you already have ${install.alreadyPresent === 1 ? 'stays as it is' : 'stay as they are'}.` : ''}
          </p>
          <p>Names change at once. Categories apply to what you add from now on.</p>
          <p>Look at FORTIS and ATCO afterwards. Both sell more than power and gas, so they may be filed wrongly.</p>
        </FormDialog>
      ) : null}
      {open === 'remove' && removal !== null ? (
        <FormDialog
          dialogId="remove-pack"
          title={`Remove ${removal.ruleCount} preset ${removal.ruleCount === 1 ? 'rule' : 'rules'}?`}
          action={removeCanadianPackAction}
          submitLabel="Remove all"
          danger
          onClose={close}
          onDone={onDone}
        >
          <p>
            {removal.transactionsRevert > 0
              ? `${removal.transactionsRevert} ${removal.transactionsRevert === 1 ? 'transaction goes' : 'transactions go'} back to the bank’s wording. `
              : ''}
            A rule you changed is yours and stays. You can add them again later.
          </p>
        </FormDialog>
      ) : null}
      {open === 'update' && update !== null ? <UpdatePack update={update} onClose={close} onDone={onDone} /> : null}
    </>
  );
}

function Part({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h3 className="font-semibold">{title}</h3>
      <div className="text-sm wrap-anywhere text-muted">{children}</div>
    </section>
  );
}

const names = (entries: readonly { pattern: string }[]) => entries.map((entry) => entry.pattern).join(', ');
const entryKey = (entry: { pattern: string; matchType: string; ruleKind: string }) => `${entry.pattern}|${entry.matchType}|${entry.ruleKind}`;
const MATCH_WORDS = { exact: 'exactly', contains: 'anywhere in the text', word: 'as a whole word' } as const;

/** What the update would do, rule by rule, before it does it. */
function UpdatePack({ update, onClose, onDone }: { update: CanadianPackUpdateDiff; onClose: () => void; onDone: (message: string) => void }) {
  return (
    <FormDialog
      dialogId="update-pack"
      title={`Update the preset rules to version ${update.toVersion}`}
      description={`You have version ${update.fromVersion ?? 'unknown'}. ${rulesWord(update.unchangedCount)} ${update.unchangedCount === 1 ? 'stays' : 'stay'} the same, and one you turned off stays off.`}
      action={applyCanadianPackUpdateAction}
      submitLabel="Update"
      onClose={onClose}
      onDone={onDone}
    >
      {update.added.length > 0 ? <Part title={`${update.added.length} new`}>{names(update.added)}</Part> : null}
      {update.changed.length > 0 ? (
        <Part title={`${update.changed.length} changed`}>
          <ul>
            {update.changed.map((entry) => (
              <li key={entryKey(entry)}>
                {entry.pattern}: {entry.before} is now {entry.after}
              </li>
            ))}
          </ul>
        </Part>
      ) : null}
      {update.skippedEdited.length > 0 ? <Part title={`${update.skippedEdited.length} left alone, because you changed them`}>{names(update.skippedEdited)}</Part> : null}
      {update.editedAway.length > 0 ? (
        <Part title={`${update.editedAway.length} not added back, because you have your own`}>
          <ul>
            {update.editedAway.map((entry) => (
              <li key={entryKey(entry)}>
                {/* The way it matches is named only where that is what changed: "IGA: yours is IGA" says nothing. */}
                {entry.pattern}: yours is{' '}
                {entry.savedAs.map((own) => (own.matchType === entry.matchType ? own.pattern : `${own.pattern}, ${MATCH_WORDS[own.matchType]}`)).join('; ')}
              </li>
            ))}
          </ul>
        </Part>
      ) : null}
      {update.removed.length > 0 ? (
        <>
          <Part title={`${update.removed.length} no longer in the preset rules`}>{names(update.removed)}</Part>
          <label className="flex min-h-11 items-center gap-2.5">
            <input type="checkbox" name="deleteRemoved" value="1" />
            Delete {update.removed.length === 1 ? 'it' : 'them'} too
          </label>
        </>
      ) : null}
    </FormDialog>
  );
}

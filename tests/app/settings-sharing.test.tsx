// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ShareFormats } from '@/app/(app)/settings/sharing/share-formats';
import { ShareRules } from '@/app/(app)/settings/sharing/share-rules';
import type { RulesExportRow } from '@/lib/packs';

const refresh = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function rule(over: Partial<RulesExportRow>): RulesExportRow {
  return { ruleId: 1, pattern: 'BEAN BARN', matchType: 'exact', ruleKind: 'category', categoryLabel: 'Coffee', renameTo: null, hitCount: 0, disabled: false, ...over };
}

const RULES: RulesExportRow[] = [
  rule({ ruleId: 1 }),
  rule({ ruleId: 2, pattern: 'OLD STORE', disabled: true }),
  rule({ ruleId: 3, pattern: 'E-TRANSFER RILEY', ruleKind: 'transfer', categoryLabel: null }),
  rule({ ruleId: 4, pattern: 'RENT 12', ruleKind: 'rename', categoryLabel: null, renameTo: 'Rent from Sam' }),
];

const saveLink = () => screen.getByRole('link', { name: /to a file/ });

/** Answers each request in turn, and keeps what was sent. */
function stubServer(...answers: { ok?: boolean; body: unknown }[]) {
  const sent: FormData[] = [];
  vi.stubGlobal('fetch', async (_url: string, init: { body: FormData }) => {
    sent.push(init.body);
    const { ok = true, body } = answers.shift()!;
    return {
      ok,
      json: async () => {
        if (body instanceof Error) throw body;
        return body;
      },
    };
  });
  return sent;
}

const file = () => new File(['{}'], 'rules.json', { type: 'application/json' });
const PREVIEW = { totalRules: 3, newRules: 2, unchanged: 1, skipped: [], inert: [], conflicts: [], newCategories: [], archivedCategories: [] };

describe('Sharing: saving rules', () => {
  it('leaves out transfers and given names until they are asked for, because they can hold a person’s name', () => {
    render(<ShareRules rows={RULES} />);
    expect(screen.queryByText(/E-TRANSFER RILEY/)).toBeNull();
    expect(screen.queryByText(/Rent from Sam/)).toBeNull();
    expect(saveLink().getAttribute('href')).toBe('/api/packs/rules/export?includeTransfers=0&includeRenames=0&exclude=');
    expect(saveLink().textContent).toBe('Save 1 rule to a file');

    fireEvent.click(screen.getByLabelText(/Include transfers/));
    fireEvent.click(screen.getByLabelText(/Include names you gave/));
    expect(screen.getByText(/Rent from Sam/)).toBeTruthy();
    expect(saveLink().getAttribute('href')).toBe('/api/packs/rules/export?includeTransfers=1&includeRenames=1&exclude=');
    expect(saveLink().textContent).toBe('Save 3 rules to a file');
  });

  it('shows a rule that is off, says it is left out, and does not count it', () => {
    render(<ShareRules rows={RULES} />);
    expect((screen.getByLabelText(/OLD STORE/) as HTMLInputElement).disabled).toBe(true);
    expect(screen.getByText(/Turned off, so it is left out/)).toBeTruthy();
  });

  it('leaves out what is unticked', () => {
    render(<ShareRules rows={[rule({}), rule({ ruleId: 9, pattern: 'MAPLE GROCER' })]} />);
    fireEvent.click(screen.getByLabelText(/MAPLE GROCER/));
    expect(saveLink().getAttribute('href')).toContain('exclude=9');
    expect(saveLink().textContent).toBe('Save 1 rule to a file');
  });
});

describe('Sharing: bringing rules in', () => {
  it('says what the file holds before anything is written, then adds it', async () => {
    const sent = stubServer(
      {
        body: {
          ...PREVIEW,
          skipped: [{ pattern: 'ODD ONE', reason: 'This app does not know that kind.' }],
          inert: [{ pattern: 'OLD STORE' }],
          conflicts: [{ pattern: 'BEAN BARN', matchType: 'exact', existingCategory: 'Coffee', incomingCategory: 'Restaurants' }],
          archivedCategories: ['Ferries'],
        },
      },
      { body: { rulesAdded: 2, rulesOverwritten: 1, rulesKept: 0, categoriesCreated: 0, rulesSkippedDetail: [{ pattern: 'ODD ONE' }] } },
    );
    render(<ShareRules rows={RULES} />);
    fireEvent.change(screen.getByLabelText('Bring in a rules file'), { target: { files: [file()] } });

    await screen.findByText(/3 rules in the file/);
    expect(sent[0].get('mode')).toBe('preview');
    expect(screen.getByText(/ODD ONE\. This app does not know that kind\./)).toBeTruthy();
    expect(screen.getByText(/they stay off: OLD STORE/)).toBeTruthy();
    expect(screen.getByText(/shows in no report/)).toBeTruthy();
    expect(screen.getByText(/yours says Coffee, theirs says Restaurants/)).toBeTruthy();

    fireEvent.change(screen.getByLabelText('Where they differ'), { target: { value: 'overwrite' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add these rules' }));
    await screen.findByText('Added 2 rules. Changed 1 to theirs. Left out: ODD ONE.');
    expect(sent[1].get('mode')).toBe('apply');
    expect(sent[1].get('onConflict')).toBe('overwrite');
    expect(refresh).toHaveBeenCalled();
  });

  it('keeps yours unless told otherwise', async () => {
    const sent = stubServer({ body: PREVIEW }, { body: { rulesAdded: 2 } });
    render(<ShareRules rows={[]} />);
    fireEvent.change(screen.getByLabelText('Bring in a rules file'), { target: { files: [file()] } });
    fireEvent.click(await screen.findByRole('button', { name: 'Add these rules' }));
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1].get('onConflict')).toBe('keep');
  });

  it.each([
    ['the server’s own words', { ok: false, body: { error: 'That file is not valid JSON.' } }, 'That file is not valid JSON.'],
    ['a plain sentence when the answer is not readable', { ok: false, body: new Error('not json') }, 'Nothing was changed.'],
  ])('a refused file shows %s, and offers nothing to add', async (_name, answer, words) => {
    stubServer(answer);
    render(<ShareRules rows={[]} />);
    fireEvent.change(screen.getByLabelText('Bring in a rules file'), { target: { files: [file()] } });
    expect((await screen.findByRole('alert')).textContent).toContain(words);
    expect(screen.queryByRole('button', { name: 'Add these rules' })).toBeNull();
  });
});

describe('Sharing: bank file formats', () => {
  it('saves the ticked ones, and names a clash before adding', async () => {
    stubServer({ body: { totalProfiles: 1, willRename: [{ from: 'Corner Bank', to: 'Corner Bank (2)' }] } }, { body: { added: ['Corner Bank (2)'] } });
    render(
      <ShareFormats
        rows={[
          { profileId: 1, name: 'Corner Bank', institution: 'Corner Bank', isBuiltin: false },
          { profileId: 2, name: 'Harbour Bank', institution: 'Harbour Bank', isBuiltin: true },
        ]}
      />,
    );
    fireEvent.click(screen.getByLabelText(/Harbour Bank/));
    expect(saveLink().getAttribute('href')).toBe('/api/packs/profiles/export?ids=1');

    fireEvent.change(screen.getByLabelText('Bring in a formats file'), { target: { files: [file()] } });
    await screen.findByText(/Corner Bank becomes Corner Bank \(2\)/);
    fireEvent.click(screen.getByRole('button', { name: 'Add 1 format' }));
    await screen.findByText('Added 1 format.');
  });
});

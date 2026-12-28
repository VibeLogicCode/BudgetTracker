'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Notice } from '@/components/ui/Notice';
import { buttonClass } from '@/components/ui/Button';

const FAILED = 'That file could not be read. Nothing was changed.';

type Answer = Record<string, unknown>;

/** One file from another household: choosing it asks the server what it holds, and only Add writes anything. */
export function useSharedFile<Preview>(url: string) {
  const router = useRouter();
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function send(chosen: File, fields: Record<string, string>): Promise<Answer | null> {
    const form = new FormData();
    form.append('file', chosen);
    for (const [name, value] of Object.entries(fields)) form.append(name, value);
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const response = await fetch(url, { method: 'POST', body: form });
      // Inside the try: a server error answers with a page, not JSON, and that has to be said too.
      const answer = (await response.json()) as Answer;
      if (response.ok) return answer;
      setError(typeof answer.error === 'string' ? answer.error : FAILED);
    } catch {
      setError(FAILED);
    } finally {
      setBusy(false);
    }
    setPreview(null);
    return null;
  }

  return {
    preview,
    busy,
    error,
    notice,
    choose: async (chosen: File | null) => {
      setFile(chosen);
      setPreview(null);
      setError(null);
      if (chosen === null) return;
      const answer = await send(chosen, { mode: 'preview' });
      if (answer !== null) setPreview(answer as Preview);
    },
    add: async (fields: Record<string, string>, describe: (answer: Answer) => string) => {
      if (file === null) return;
      const answer = await send(file, { mode: 'apply', ...fields });
      if (answer === null) return;
      setPreview(null);
      setNotice(describe(answer));
      router.refresh();
    },
  };
}

const FILE_BUTTON =
  'file:min-h-11 file:rounded-md file:border-0 file:bg-accent-soft file:px-3 file:font-medium file:text-accent-soft-fg sm:file:min-h-9';

export function FileChooser({
  label,
  busy,
  error,
  notice,
  onChoose,
}: {
  label: string;
  busy: boolean;
  error: string | null;
  notice: string | null;
  onChoose: (file: File | null) => void;
}) {
  return (
    <>
      <label className="flex flex-col items-start gap-1.5">
        <span className="field-label">{label}</span>
        <input
          type="file"
          accept="application/json,.json"
          disabled={busy}
          onChange={(event) => onChoose(event.target.files?.[0] ?? null)}
          className={`max-w-full text-sm text-muted file:mr-3 file:cursor-pointer ${FILE_BUTTON}`}
        />
      </label>
      {error ? <Notice tone="error">{error}</Notice> : null}
      {notice ? <Notice tone="success">{notice}</Notice> : null}
    </>
  );
}

/** A list to untick lines from before a file is saved. */
export function PickList({
  items,
  isPicked,
  onToggle,
}: {
  items: readonly { id: number; name: string; detail: string; off?: boolean }[];
  isPicked: (id: number) => boolean;
  onToggle: (id: number) => void;
}) {
  return (
    <ul className="max-h-72 divide-y divide-line overflow-y-auto border-y border-line">
      {items.map((item) => (
        <li key={item.id}>
          <label className={`flex min-h-11 items-center gap-3 px-0.5 py-1.5 ${item.off ? 'text-muted' : ''}`}>
            <input
              type="checkbox"
              checked={!item.off && isPicked(item.id)}
              disabled={item.off}
              onChange={() => onToggle(item.id)}
            />
            <span className="min-w-0 flex-1 wrap-anywhere">
              {item.name} <span className="text-sm text-muted">{item.detail}</span>
            </span>
          </label>
        </li>
      ))}
    </ul>
  );
}

/** A plain link: the browser saves the answer as a file. */
export function SaveFileLink({ href, count, children }: { href: string; count: number; children: React.ReactNode }) {
  return count > 0 ? (
    <a href={href} download className={buttonClass('secondary', 'md', 'w-fit')}>
      {children}
    </a>
  ) : null;
}

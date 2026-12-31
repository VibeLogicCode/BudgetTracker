import type { BoxWords } from '../loan-words';

/** What saving the form will do. It holds its place while the figures are on their way, so nothing jumps. */
export function EffectBox({ words }: { words: BoxWords | null }) {
  return (
    <div role="status" className={`min-h-16 rounded-md bg-surface-2 px-3.5 py-3 ${words === null ? 'invisible' : ''}`.trim()}>
      <p className="text-md text-ink">{words?.title}</p>
      <p className="text-sm text-muted empty:hidden">{words?.note}</p>
    </div>
  );
}

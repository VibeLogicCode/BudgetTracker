import { useId } from 'react';
import { labelClass } from './form';

/** Two or three answers side by side, each one tap. `label` is the question, or the sentence they finish. */
export function Answers<T extends string>({
  label,
  options,
  value,
  onPick,
}: {
  label: string;
  options: readonly { label: string; value: T }[];
  /** Null while nobody has answered. */
  value: T | null;
  onPick: (value: T) => void;
}) {
  const id = useId();
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
      <span id={id} className={labelClass}>
        {label}
      </span>
      <div role="group" aria-labelledby={id} className="flex max-w-full flex-wrap gap-0.5 rounded-md bg-surface-3 p-0.5">
        {options.map((option) => {
          const on = option.value === value;
          return (
            <button
              key={option.value}
              type="button"
              aria-pressed={on}
              onClick={() => (on ? undefined : onPick(option.value))}
              className={`tabnum min-h-11 rounded-sm px-3 py-1 text-left text-sm wrap-anywhere sm:min-h-8 ${
                on ? 'bg-surface font-semibold text-ink shadow-flat' : 'font-medium text-muted hover:text-ink'
              }`}
            >
              {option.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

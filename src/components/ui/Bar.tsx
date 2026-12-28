export type BarFill = 'accent' | 'savings';

const FILL: Record<BarFill, string> = { accent: 'bg-bar-fill', savings: 'bg-savings' };

/**
 * How much of a limit is used. Past the limit the whole width is the amount used, and the part over
 * the limit takes the negative bar colour. Numbers are any one unit, cents included.
 */
export function Bar({
  value,
  max,
  tone = 'accent',
  label,
}: {
  value: number;
  max: number;
  tone?: BarFill;
  /** A sentence for a screen reader. Leave it out when the same figures are written beside the bar. */
  label?: string;
}) {
  const limit = Math.max(0, max);
  const over = value > limit;
  const within = value <= 0 ? 0 : over ? (limit / value) * 100 : (value / limit) * 100;
  return (
    <div
      {...(label ? { role: 'img', 'aria-label': label } : { 'aria-hidden': true })}
      className="flex h-2 w-full gap-0.5 overflow-hidden rounded-[3px] bg-bar-track"
    >
      {within > 0 ? <span data-part="within" style={{ width: `${within}%` }} className={FILL[tone]} /> : null}
      {over ? <span data-part="over" style={{ width: `${100 - within}%` }} className="bg-negative-bar" /> : null}
    </div>
  );
}

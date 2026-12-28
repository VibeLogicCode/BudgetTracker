import { useId, type ReactNode } from 'react';
import Link from 'next/link';
import { BackLink } from '@/components/ui/BackLink';
import { ExpandIcon } from '@/components/ui/icons';
import { PageHeader } from '@/components/ui/PageHeader';
import { PLACES, type Place } from '@/lib/places';

/** One page of Settings: the way back, the title, and a width that is easy to read. */
export function SettingsFrame({
  title,
  description,
  back = PLACES.settings,
  actions,
  wide = false,
  children,
}: {
  title: string;
  description?: ReactNode;
  /** The page this one was opened from, or null for a person who may not open it. */
  back?: Place | null;
  actions?: ReactNode;
  /** For a page that holds a wide table. */
  wide?: boolean;
  children: ReactNode;
}) {
  return (
    <div className={`flex flex-col gap-6 ${wide ? 'max-w-5xl' : 'max-w-3xl'}`}>
      <div className="flex flex-col gap-3">
        {back ? <BackLink href={back.href}>Back to {back.label}</BackLink> : null}
        <PageHeader title={title} description={description} actions={actions} />
      </div>
      {children}
    </div>
  );
}

/** A heading and what is under it. No box round it. */
export function Section({
  title,
  description,
  action,
  id,
  children,
}: {
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  /** An address on the page, e.g. `#two-step`. */
  id?: string;
  children: ReactNode;
}) {
  const headingId = useId();
  return (
    <section id={id} aria-labelledby={headingId} className="flex min-w-0 scroll-mt-6 flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="min-w-0">
          <h2 id={headingId} className="text-lg font-semibold text-ink">
            {title}
          </h2>
          {description ? <p className="text-sm text-muted">{description}</p> : null}
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}

/** A list of lines with a rule between them. `label` names it where no heading does. */
export function Rows({ label, children }: { label?: string; children: ReactNode }) {
  return (
    <ul aria-label={label} className="divide-y divide-line border-y border-line">
      {children}
    </ul>
  );
}

const LINE = 'flex min-h-14 items-center gap-3.5 px-0.5 py-2.5';

export function Row({ children, wrap = false, id }: { children: ReactNode; wrap?: boolean; id?: string }) {
  return (
    <li id={id} className={`${LINE} ${wrap ? 'flex-wrap' : ''}`}>
      {children}
    </li>
  );
}

/** The words of a line: what it is, and one small line about it. */
export function RowText({ title, detail }: { title: ReactNode; detail?: ReactNode }) {
  return (
    <span className="min-w-0 flex-1">
      <span className="block font-semibold wrap-anywhere text-ink">{title}</span>
      {detail ? <span className="block text-sm wrap-anywhere text-muted">{detail}</span> : null}
    </span>
  );
}

export function LinkRow({ href, label, detail }: { href: string; label: string; detail?: ReactNode }) {
  return (
    <li>
      <Link href={href} className={`${LINE} hover:bg-surface-2`}>
        <RowText title={label} detail={detail} />
        <ExpandIcon aria-hidden="true" className="size-4.5 shrink-0 text-muted" />
      </Link>
    </li>
  );
}

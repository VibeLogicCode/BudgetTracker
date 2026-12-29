import type { ReactNode } from 'react';
import Link from 'next/link';
import { PageHeader } from '@/components/ui/PageHeader';
import { requireUser } from '@/lib/auth/session';
import { isSelfScoped } from '@/lib/auth/viewer';
import { UNDO_MINUTES } from '@/lib/changes';
import { PLACES, type PlaceId } from '@/lib/places';
import { PLACE_NOTES, WHERE_TO_FIND, WORDS } from './content';

export const dynamic = 'force-dynamic';

const TEXT = 'max-w-prose text-md text-ink';

function To({ place }: { place: PlaceId }) {
  const { href, label } = PLACES[place];
  return (
    <Link href={href} className="font-medium text-accent-text hover:underline">
      {label}
    </Link>
  );
}

function Part({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-3">
      <h2 className="text-lg font-semibold text-ink">{title}</h2>
      {children}
    </section>
  );
}

function Lines({ rows }: { rows: readonly { key: string; term: ReactNode; text: string }[] }) {
  return (
    <dl className="divide-y divide-line border-y border-line">
      {rows.map((row) => (
        <div key={row.key} className="grid gap-x-4 gap-y-0.5 py-3 sm:grid-cols-[12rem_1fr]">
          <dt className="font-semibold text-ink">{row.term}</dt>
          <dd className="text-ink">{row.text}</dd>
        </div>
      ))}
    </dl>
  );
}

/** One page, about 900 words at most, nothing folded: the browser's own print makes a paper copy of it. */
export default async function HelpPage() {
  const user = await requireUser();
  const selfOnly = isSelfScoped(user);
  const placeRows = (notes: readonly { id: PlaceId; note: string }[]) =>
    notes.map(({ id, note }) => ({ key: id, term: <To place={id} />, text: note }));

  return (
    <div className="flex max-w-3xl flex-col gap-8">
      <PageHeader title={PLACES.help.label} />
      {selfOnly ? <OwnThingsOnly /> : <Household />}
      {selfOnly ? null : (
        <>
          <Part title="What each place is for">
            <Lines rows={placeRows(PLACE_NOTES)} />
          </Part>
          <Part title="Where to find it in Settings">
            <Lines rows={placeRows(WHERE_TO_FIND.filter((row) => !row.adminOnly || user.role === 'admin'))} />
          </Part>
        </>
      )}
      <Part title="Words used here">
        <Lines
          rows={WORDS.filter((row) => row.everyone || !selfOnly).map(({ word, means }) => ({
            key: word,
            term: word,
            text: means,
          }))}
        />
      </Part>
    </div>
  );
}

function OwnThingsOnly() {
  return (
    <Part title="What you can do">
      <p className={TEXT}>
        You see your own purchases and nobody else’s. <To place="home" /> shows what you spent this month.
      </p>
      <p className={TEXT}>
        Open a purchase under <To place="transactions" /> to choose its category or write a note. It saves as you change it.
      </p>
      <p className={TEXT}>
        Your password, and light or dark, are under <To place="signIn" />.
      </p>
    </Part>
  );
}

function Household() {
  return (
    <>
      <Part title="Once a month">
        <ol className={`flex list-decimal flex-col gap-2 pl-5 ${TEXT}`}>
          <li>
            Open <To place="import" /> and drop in the files from your bank. Skip this if the bank is connected.
          </li>
          <li>
            Open <To place="review" /> and work through what is there.
          </li>
          <li>
            Look at <To place="home" />. The big number is what is left to spend.
          </li>
        </ol>
      </Part>

      <Part title="How Review works">
        <p className={TEXT}>
          Most purchases are filed for you. Review holds the rest: stores the app has not seen before, its suggestions, and stores
          you want to be asked about.
        </p>
        <ul className={`flex list-disc flex-col gap-2 pl-5 ${TEXT}`}>
          <li>
            <b>Check and accept.</b> Each line is one store, with a category filled in. Change what is wrong, then press Accept. Every
            ticked line is filed at once.
          </li>
          <li>
            <b>Pick one by one.</b> Some stores sell all kinds of things. Their purchases are listed one by one, so each can have
            its own category.
          </li>
          <li>
            <b>Edit.</b> Opens one purchase, to split it between categories, count it toward a loan, or say its store is a bill.
          </li>
          <li>
            <b>Only part of it for a loan.</b> Pay can arrive with a repayment in it. Open the deposit, pick the loan under Part of
            a bill or loan, press Only part… and type how much. That much comes off the loan and is not income. The rest is filed
            like any other purchase.
          </li>
        </ul>
      </Part>

      <Part title="How Next time works">
        <p className={TEXT}>Each store has one answer to “what happens next time?”</p>
        <ul className={`flex list-disc flex-col gap-2 pl-5 ${TEXT}`}>
          <li>
            <b>File as a category.</b> New purchases go straight there and never wait.
          </li>
          <li>
            <b>Ask me.</b> New purchases wait in Review until you pick.
          </li>
        </ul>
        <p className={TEXT}>
          You can change it in Review, or on any purchase from that store. Changing the category of one purchase changes only that
          purchase. If you correct the same store twice, the app starts asking about it and tells you on <To place="home" />.
        </p>
      </Part>

      <Part title="Taking something back">
        <p className={TEXT}>
          Changes save as you make them. For {UNDO_MINUTES} minutes, Undo puts things back as they were. If you changed the same
          purchase again since, undo the newer change first. After that, open the purchase and change it by hand. Deleting asks you
          first.
        </p>
      </Part>
    </>
  );
}

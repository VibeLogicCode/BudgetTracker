'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { addressOf, type Query } from './address';

const WAIT_MS = 300;

/** Finds as a person types. The address follows, so the list can be sorted, shared and come back to. */
export function SearchBox({ query }: { query: Query }) {
  const router = useRouter();
  const shown = query.q ?? '';
  const [text, setText] = useState(shown);
  const [asked, setAsked] = useState(shown);
  const [seen, setSeen] = useState(shown);
  // A search this box did not ask for came from another control, like Clear.
  if (shown !== seen) {
    setSeen(shown);
    if (shown !== asked) {
      setAsked(shown);
      setText(shown);
    }
  }

  const wanted = text.trim();
  function find() {
    setAsked(wanted);
    router.replace(addressOf(query, { q: wanted === '' ? null : wanted, by: null, id: null }), { scroll: false });
  }
  useEffect(() => {
    if (wanted === asked) return;
    const timer = setTimeout(find, WAIT_MS);
    return () => clearTimeout(timer);
    // A new address while typing asks again with the filters it has now.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wanted, asked, query]);

  return (
    <form
      role="search"
      onSubmit={(event) => {
        event.preventDefault();
        if (wanted !== asked) find();
      }}
      className="w-full max-sm:order-last sm:w-72"
    >
      <input
        type="search"
        aria-label="Search store, category or amount"
        placeholder="Search store, category or amount"
        autoComplete="off"
        maxLength={200}
        value={text}
        onChange={(event) => setText(event.target.value)}
        className="field-control"
      />
    </form>
  );
}

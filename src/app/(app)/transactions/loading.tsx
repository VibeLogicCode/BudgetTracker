/** The page's own shape, for as long as the list is being read. */
export default function TransactionsLoading() {
  const grey = 'motion-keep animate-pulse rounded-sm bg-surface-2';
  return (
    <div data-page-width="wide" className="flex flex-col gap-5">
      <p role="status" className="sr-only">
        Loading your transactions…
      </p>
      <span className={`h-9 w-52 ${grey}`} />
      <span className={`h-5 w-32 ${grey}`} />
      <div className="flex flex-col gap-2.5">
        {[0, 1, 2, 3, 4, 5, 6, 7].map((row) => (
          <span key={row} className={`h-8 w-full ${grey}`} />
        ))}
      </div>
    </div>
  );
}

import { isSameOriginOrHeaderless } from '@/lib/auth/csrf';
import { userFromRequest } from '@/lib/auth/session';
import { mustChangePassword, viewerFor } from '@/lib/auth/users';
import { isIsoDate, todayIso } from '@/lib/dates';
import { loanOnDay, previewPayment } from '@/lib/loans';
import { getWarrantyItem } from '@/lib/warranty/items';

export const dynamic = 'force-dynamic';

/** Ten billion dollars: past anything a household types, and far inside what adds up exactly. */
const MAX_CENTS = 1_000_000_000_000;

/**
 * What the app has for a loan on a given day, and what a payment of that day would do (review F3).
 *
 * A balance is held against the figure for ITS day, never today's: a statement is often weeks old, and
 * on a mortgage that gap is real money. With `cents` and `what` it also answers what a payment would
 * do, from the same walk that will save it.
 *
 * The same gate as ledger.csv beside it, for the same reason -- a loan's figures are among the
 * most private the app holds, so the read is no weaker than the page.
 */
export async function GET(request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
  if (!isSameOriginOrHeaderless(request.headers)) return Response.json({ error: 'Forbidden' }, { status: 403 });

  const user = userFromRequest(request);
  if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });
  if (mustChangePassword(user.id)) return Response.json({ error: 'Forbidden' }, { status: 403 });

  const viewer = viewerFor(user.id);
  if (viewer === null) return Response.json({ error: 'Unauthorized' }, { status: 401 });

  const itemId = Number((await context.params).id);
  if (!Number.isInteger(itemId) || itemId <= 0) return Response.json({ error: 'Bad Request' }, { status: 400 });

  const query = new URL(request.url).searchParams;
  const today = todayIso();
  const asOf = query.get('asOf') ?? today;
  if (!isIsoDate(asOf)) return Response.json({ error: 'Enter the date as YYYY-MM-DD.' }, { status: 400 });
  // Forward of today the engine would walk periods that have not happened, which is not an
  // estimate of anything -- and both forms refuse such a date on the way in as well.
  if (asOf > today) return Response.json({ error: 'That date is in the future.' }, { status: 400 });

  const cents = query.has('cents') ? Number(query.get('cents')) : null;
  const what = query.get('what');
  if (cents !== null && !(Number.isInteger(cents) && cents > 0 && cents <= MAX_CENTS && (what === 'payment' || what === 'more'))) {
    return Response.json({ error: 'Bad Request' }, { status: 400 });
  }

  // Ownership first, THEN the figures: a 200 for an item the viewer cannot see would leak them
  // even with nothing else in the body.
  if (getWarrantyItem(itemId, viewer) === null) return Response.json({ error: 'Not Found' }, { status: 404 });

  const without = Number(query.get('without'));
  const preview =
    cents === null
      ? undefined
      : previewPayment({
          itemId,
          date: asOf,
          cents: what === 'payment' ? -cents : cents,
          after: query.get('after') === '1',
          ...(Number.isInteger(without) && without > 0 ? { without } : {}),
          today,
        });
  return Response.json({ asOf, ...loanOnDay(itemId, asOf, query.get('change') === '1'), preview }, { status: 200 });
}

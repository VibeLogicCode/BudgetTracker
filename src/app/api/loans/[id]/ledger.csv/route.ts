import { isSameOriginOrHeaderless } from '@/lib/auth/csrf';
import { userFromRequest } from '@/lib/auth/session';
import { mustChangePassword, viewerFor } from '@/lib/auth/users';
import { todayIso } from '@/lib/dates';
import { itemLedger, listLoanAnchors, loanHistory } from '@/lib/loans';
import { LEDGER_ROW_WORDS } from '@/lib/loans/basis-labels';
import { loanLines } from '@/lib/loans/lines';
import { toCsv } from '@/lib/reports';
import { getWarrantyItem } from '@/lib/warranty/items';

/**
 * A loan's history as a spreadsheet (ledger spec U7): the lines of its page, oldest first, so that each
 * balance is the one above it and what the line changed.
 *
 * Same origin-and-session gate as every other CSV route here, and one addition: the item is
 * fetched THROUGH the viewer, so a self-scoped member downloading a loan they cannot see on screen
 * gets the same 404 the page would give them. A loan's ledger is the most private table the app
 * holds -- what is owed, to whom, and at what rate -- so the download is no weaker than the view.
 */
export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  if (!isSameOriginOrHeaderless(request.headers)) return new Response('Forbidden', { status: 403 });

  const user = userFromRequest(request);
  if (!user) return new Response('Unauthorized', { status: 401 });
  if (mustChangePassword(user.id)) return new Response('Finish setting your password first.', { status: 403 });

  const viewer = viewerFor(user.id);
  if (viewer === null) return new Response('Unauthorized', { status: 401 });

  const itemId = Number((await context.params).id);
  if (!Number.isInteger(itemId) || itemId <= 0) return new Response('Bad Request', { status: 400 });

  // Ownership first, THEN the ledger: reading the ledger of an item the viewer cannot see would
  // leak its figures through a 200 even if nothing else did.
  const item = getWarrantyItem(itemId, viewer);
  if (item === null) return new Response('Not Found', { status: 404 });

  const today = todayIso();
  const history = loanHistory(itemId, today, viewer);
  if (history === null) return new Response('Not Found', { status: 404 });

  const lines = loanLines({
    history,
    payments: itemLedger(itemId, viewer).rows,
    checks: listLoanAnchors(itemId).filter((anchor) => anchor.retractedAt === null),
    today,
  }).reverse();
  const dollars = (cents: number | null | undefined): string => (cents === null || cents === undefined ? '' : (cents / 100).toFixed(2));
  const words = LEDGER_ROW_WORDS[item.loanDirection];
  const where = { counted: '', inside: ', already in the first balance', ahead: ', not counted yet', alone: '' };
  const rows = lines.map((line) => {
    const repaid = line.kind === 'payment' && line.state === 'counted' ? Math.abs(line.changeCents ?? 0) : null;
    return {
      Date: line.date,
      What: words[line.kind] + where[line.state],
      Amount: dollars(line.payment === undefined ? null : Math.abs(line.payment.amountCents)),
      Change: line.state === 'counted' ? dollars(line.changeCents) : '',
      Balance: dollars(line.balanceCents),
      'To interest': repaid === null ? '' : dollars(line.interestCents),
      'Off the loan': repaid === null ? '' : dollars(repaid - line.interestCents),
      Description: line.payment?.merchant ?? '',
      Account: line.payment?.accountName ?? '',
      Note: line.payment?.notes ?? line.check?.note ?? '',
    };
  });
  if (history.accruedCents > 0) {
    rows.push({ Date: today, What: 'Interest so far', Amount: '', Change: dollars(history.accruedCents), Balance: dollars(history.owingCents), 'To interest': '', 'Off the loan': '', Description: '', Account: '', Note: '' });
  }
  const csv = toCsv(
    rows,
    (['Date', 'What', 'Amount', 'Change', 'Balance', 'To interest', 'Off the loan', 'Description', 'Account', 'Note'] as const).map((key) => ({ key, header: key })),
  );

  return new Response(csv, {
    status: 200,
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="loan-${itemId}-ledger.csv"`,
      'cache-control': 'no-store',
    },
  });
}

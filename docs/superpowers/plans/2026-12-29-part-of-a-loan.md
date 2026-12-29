# Part of a transaction on a loan: plan (2.1.0)

**Goal:** One deposit or payment can be partly a loan and partly something else, and the loan, the income and the spending each count only their own part.

**The case it is for:** pay arrives as one deposit of $2,220.00. $2,100.00 is salary. $120.00 is work paying back expenses that are kept as a loan the household is owed. Today, linking the deposit to that loan takes the whole $2,220.00 off the loan and drops the whole deposit from income, because `NOT_PRINCIPAL_MOVEMENT` works on whole transactions.

**Spec:** this file. It extends `2026-12-28-redesign.md` and `2026-12-29-purchase-tools.md`; the Global Constraints apply unchanged (public repository, invented data only, no new dependency, words and marks, 44 px targets on a phone, no sideways scroll at 390, 768 and 1280 px, adults only for these tools).

## Decisions

### Storage and rules

1. **A split part may name a loan, and may leave its category open.** Migration 0036 gives `transaction_splits` a nullable `loan_item_id` (set to null when the loan is deleted) and makes `category_id` nullable. 0035 has shipped and is not edited. Existing parts are untouched.
   - `category_id` null means the part follows the transaction's own category, as `person_set = 0` follows its person. `EFFECTIVE_CATEGORY` already reads it that way.
   - Every part of a split a person makes in the dialog has a category or a loan. Only the short way (decision 5) writes a part with neither: the rest.
2. **`loan_payments` stays one row for each transaction and loan.** Its `amount_cents` is the size of the payment: the whole transaction, or the sum of the parts on that loan. Every reader takes a payment's size from there with the transaction's sign, never from `transactions.amount_cents`. For whole links the two are equal, so no existing figure moves.
3. **A transaction is on loans whole or by parts, never both.**
   - Giving a part to a loan the whole transaction is on replaces that link.
   - When the whole transaction is on another loan or on a bill, it is refused: "It already counts in full on Car loan. Unlink it there first."
   - With a part on a loan, a whole link is refused the same way, and the automatic matchers leave the transaction alone.
4. **What counts where.** Each part by itself follows the table in `src/lib/spend-where.ts`.
   - A part paid back to us, lent out or borrowed is neither income nor spending.
   - A part paying back what the household owes is spending in its category, so it needs one: "Pick a category too. Paying back a loan is spending."
   - The other parts count as they do now. A whole link behaves exactly as before.
   - The rule has two readers: one for joined parts, one for whole transactions (insights, recurring, unusual charges, the Transactions filters). A whole-transaction read takes the amount without the parts that do not count, and leaves the transaction out when nothing is left.

### Screens

5. **The panel, the short way.** Picking a loan under "Part of a bill or loan" still links the whole amount at once.
   - Under the link: "Counts the whole $2,220.00." and a text button "Only part…". It opens one amount field, "How much of it", and "Save" and "Cancel". The field starts with what is owing on the loan when that is less than the transaction, else empty.
   - Saving $120.00 writes two parts: $120.00 on the loan, and the rest following the transaction's category. The purchase still looks like one purchase: its Category field stays, with the line "For the other $2,100.00." under it, and the link reads "Work expenses, $120.00 of $2,220.00" with "Change…" and "Unlink".
   - With no category yet it still waits in Review, for the rest. Answering that in Review, or in the panel, works as for any purchase. With a category it is filed.
   - "Split…" opens the dialog with both parts, the rest showing the transaction's category or "Pick a category".
   - An amount of zero, or more than the transaction, is refused in words. The whole amount goes back to a whole link.
   - The 2.0.1 line "A loan counts the whole …, not one part." goes.
6. **The split dialog, the full way.** Each part's picker holds the categories and, above them, a group "Loans". A part on a loan the household owes, with money going out, asks for a category in a second field. Two parts on one loan are one payment.
7. **Lines and names.** In Review the filed line reads "Filed as **$120.00 on Work expenses**, rest **Salary**". All shows the category of the rest. A transaction only partly on a loan keeps its own name.
8. **A loan's name on a whole transaction reads the right way round.** Money out to a loan the household owes reads "Payment to Car loan", not "Repayment from Car loan"; money in from one reads "Loan from …". Lent loans keep "Loan to …" and "Repayment from …". The migration rewrites labels the app itself wrote that match the old wording exactly.
9. **Changing it.** Editing or removing the split, unlinking, deleting the loan or the transaction, undoing the import, setting the import aside and restoring it each move the loan back or forward to match. The person's own changes have Undo. Unlinking a part gives it back to the transaction's own category; when only one following part is left, the split goes.
10. **The loan page** shows "$120.00 of $2,220.00" wherever it lists such a payment.
11. **Not in scope:** part of a deposit on a bill's due date; fees and interest.

## Order

1. Storage, `setTransactionSplits`, link, unlink, replay, and every reader inside `loans.ts`, the ledger and the undo record.
2. The money rule and its readers: budgets, reports, tax, history, insights, anomalies, recurring, month check-in, income and "left to spend", person scopes, Transactions filters and totals, exports.
3. Panel, dialog, Review, loan page, Help, README.

Each step lands with its tests and leaves the app working.

## Review Focus

1. The same $2,220.00 read by Home, Budget, Reports, the year-end pack and the tax export: one answer, $2,100.00 of income.
2. A part on a loan when the parent has a category, has none, and gets one later from Review, from a rule and from "Remember this".
3. Undo in any order after: short way, dialog, editing $120.00 to $150.00, unlink, an answer about the store.
4. A split with a person on each part, seen by that person and by a self-only member: no loan name and no amount that is not theirs.
5. A database from before 0036: every loan balance, budget, report and yearly figure is the same after the upgrade, and an older backup restores.

## Tests that decide it

1. The case above, by the short way and by the full way: loan down by $120.00, income up by $2,100.00, Home's left to spend counts $2,100.00, and Reports, Budget, the year and the tax export agree.
2. Undo, editing $120.00 to $150.00, removing the split, deleting the transaction, undoing its import, deleting the loan: every figure returns to what it was.
3. Money out: $500.00 with $400.00 to a loan the household owes and $100.00 groceries: spending stays $500.00 and the loan falls by $400.00. The same with money lent: spending is $100.00.
4. A statement balance newer than the deposit: the part moves nothing, as for whole links. A loan started from a purchase, then cut to a part, opens at the right figure.
5. An existing household upgrades with no figure changed.
6. The parts never add up to more or less than the transaction; two parts on one loan are one payment.

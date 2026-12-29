# Purchase tools in Review: plan (2.0.1)

**Goal:** From any purchase in Review a person can see that it opens, split it, tie it to a loan and say it comes back every month, and nothing they answer there disappears without a line and Undo.

**Spec:** this file. It extends `2026-12-28-redesign.md`; its Global Constraints apply unchanged (public repository, invented data only, no new dependency, words and marks, 44 px targets on a phone, no sideways scroll at 390, 768 and 1280 px, adults only for these tools).

## Decisions

1. **"Edit" on every purchase in Review.** Accent text button, the word the app already uses for opening the panel.
   - Pick one by one: its own column just left of the amount, on every row, filed or not. At 390 px line one reads date, person, Edit, amount. The date becomes plain text. The filed row's later "Edit" goes; Undo stays.
   - Check and accept: in an opened store each purchase stays one button, reading "Dec 25  −$69.98  Edit". One column on a phone.
2. **A loan link, a split or a transfer set from the panel counts as answered and stays, with Undo.** Today `REVIEW_WHERE` drops the row and `reread` in `use-review.ts` skips a purchase not filed during this visit, so it vanishes. A category chosen in the panel goes the same way and gets the same treatment.
   - Pick one by one: the row stays in place as "Filed as **a split**", "Filed as **part of Car loan**", "Filed as **a transfer**" or "Filed as **Groceries**", with Undo, and counts in "2 of 3 filed".
   - Check and accept: it leaves its store row and joins Filed just now: "Filed **CORNER BISTRO**, −$69.98 as a split", with Undo.
   - Undo says "Undone. It is back in Review." When it takes more back it says so: "Undone, with 1 later change. 2 purchases are back in Review."
   - "Start this loan" records a change too. Undoing it unlinks the purchase; the loan stays, and reads $0.00 in both directions while nothing else ever set or moved its balance. Linking the purchase again brings the figure back.
   - A person picked in the list before Edit is pressed shows in the panel and is saved with the category, split, loan or transfer given there. Opening the panel saves nothing.
   - A store has one answer for next time, so every filed line of it shows the current one.
   - A link to a bill alone is not an answer: the purchase still needs a category and stays waiting.
   - A reload drops the filed lines, as it does now.
3. **Split leaves More.** A text button "Split…" at the right end of the Category label line, styled like "Edit name". Not for a transfer or a zero amount. A split purchase keeps its parts list and its way to change them. More keeps "Show all from {store}" and "Delete…".
4. **"Is {STORE} a bill?"** in the panel, directly under "Next time, for {STORE}" and above Person, in the same two-answer control. Answers: "Yes, it comes back" and "Not a bill". While unanswered: "Not decided yet. The same charge every month counts by itself."
   - Writes the store's mark through `setRecurringMarks`, by its own adults-only action. The Bills tab's `setBillMarkAction` refuses stores it is not showing, so it is not reused.
   - The purchase itself does not change.
   - Panel foot, with Undo: "Saved. STREAMBOX is now under Bills." or "Saved. STREAMBOX is not counted as a bill."
   - The answer holds for the store as the panel names it, whatever spellings the bank uses for it. Under Bills, a store listed as more than one bill is answered one bill at a time, and its other bills keep what they had.
   - Not offered to a self-only member, or for a purchase with no store name, a transfer, money in, or one already part of a typed bill.
   - "Part of a bill or loan" stays below Kind: that is about this one purchase.
5. **`PartOfField`.** The option "New…" reads "New bill, loan or warranty…" ("New loan…" for money in). A linked purchase shows its links and, under them, the picker labelled "Also part of", as far as the engine allows a second link.
   - A loan counts the whole purchase. When the purchase has parts and is linked to a loan, or its picker is showing loans, one muted line under the field says so: "A loan counts the whole $500.00, not one part." Not shown for a purchase without parts.

## Tests

1. Both lists at 390 and 1280 px: Edit shows without hover; a date from another year, a long name and a seven-figure amount do not scroll sideways.
2. Split one purchase, tie one to a loan, start a loan from a store's only purchase, set one to transfer: each line stays, Undo returns it, a reload drops it. The server records a change for each.
3. The bill question on a first charge, and on a store that asks and is paid the same each month: listed once under Bills. A store the bank spells two ways: one answer covers both. Undo restores what was there before, including no answer. A self-only member is refused on the server.
4. A bill link alone leaves the purchase waiting.

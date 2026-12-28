# Whole-app review: UI, flows and logic (v1.64.1)

Date: 2026-12-27. Reviewed: the running build on an invented household, 71 supplied screenshots, about 40 more taken while clicking through, a second empty install for the first-run walk, and the code behind what looked wrong.

## Summary

**The owner is right.** The app looks like one product and behaves like ten. It does the hard things well: import, categorizing, budgets and loan maths are sound. What is missing is rank. Every feature that shipped got its own place, its own words and its own way of asking for attention, and nothing was ever taken away or pushed down.

**Three root causes.**

1. **Organised by what was built, not by what a household does.** A monthly charge can live in six places. A transaction can be edited through six different controls. The navigation has 12 entries, Settings has 9 more pages.
2. **The app asks instead of deciding.** On the test household the admin faces six separate queues that want sign-off: 43 rows to review, 4 imports to "check", 11 merchants to mark recurring, 3 charges to "look" at, 2 loans "not checked", 13 months "not closed". That is why it feels like work.
3. **A transaction has no home.** There is no place to open one row and see everything about it. So every new per-row feature went into the three-dot menu. It now has 13 options (14 in Review), in the order they were built.

**Recommendation: redesign the front, keep the engine.** Cutting and merging the current pages will not reach the level of a published consumer app, because the page list itself is the problem. The data, import, rules, budgets and loan calculations stay as they are. No data migration is needed for the redesign.

**The target in one paragraph.** Five places: Home, Transactions, Budget, Bills & loans, Reports. Home answers one question (how much is left this month) and lists what needs you, in one list. A transaction opens in one panel that holds everything the menu holds today. Review becomes a tab called "To sort". Import becomes a button. Recurring, Insights, subscriptions, bills, loans and warranties become one place. The kid sees two places, not nine.

| | Now | Target |
|---|---|---|
| Top-level places (admin) | 12 | 5, plus Settings |
| Top-level places (kid) | 9 | 2 |
| Blocks on the first page | 20 | 6 |
| Options in the transaction three-dot menu | 13 (14 in Review) | 0 on the row, 3 in the panel |
| Queues that ask for sign-off | 6 | 1 |
| Ways to change a category | 6 | 1 panel, plus the picker on the row |
| Cards on Reports | 12 | 5 |
| Settings pages | 9 | 7, grouped in 3 |

**First three steps**, all cheap and all on the current app: (1) stop asking for sign-off on things the app already did, (2) cut the dashboard to the blocks that are not repeats, (3) take Review, Import, Recurring and Help out of the rail and fix the kid's view. Then the restructure starts with the transaction panel.

**Seven real defects** were confirmed on the way. The one that matters: a kid's account can write a household-wide rule with one click (section 6).

**Update, 2026-12-28.** The owner settled all 13 decisions (section 11). The redesign ships as one release and nothing is fixed in the current app first, so the interim versions in "First three steps" are not built (see the note at the top of section 9). Section 13 answers three follow-up problems in sorting: stores where no single category is right, no way back from a slip, and the row that leaves before the person is set. It adds three decisions, 14 to 16.

---

## 1. Verdict

### The one job

Tell a household, each month, where the money went and whether they are okay, with as little bookkeeping as possible.

The original design said the same. Its page list was eight pages: Dashboard, Transactions, Review, Import, Budgets, Goals, Reports, Settings. It listed as *not* part of version 1: notifications, receipts and attachments, recurring-charge detection, transfer matching (`docs/superpowers/specs/2026-08-15-budget-tracker-design.md`, "Non-goals"). All of those have shipped since, along with loans with six ways to charge interest, warranties, bills with installments, net worth, cash runway, a year-end pack, optional AI and an updater. About 100 releases in three months.

### What competes with the job

These are the "apps" inside the app. Each has its own nouns, its own list page and its own alerts.

| # | Mini-app | Where it shows |
|---|---|---|
| 1 | The ledger: import, categorize, review | Transactions, Review, Import |
| 2 | Budgeting | Budgets, half the Dashboard |
| 3 | Savings goals | Goals, Dashboard |
| 4 | Loan accounting with an interest ledger | Loans & Coverage, Dashboard, Reports |
| 5 | Bills and subscriptions tracker | Loans & Coverage, Dashboard ("Coming up") |
| 6 | Paperwork drawer: warranties, receipts, reading photos | Loans & Coverage, Dashboard ("Coming due") |
| 7 | Recurring-charge detector and alerts | Insights, Recurring, Dashboard, row menus |
| 8 | Analytics and tax pack | Reports (12 cards) |
| 9 | Rules console | Settings, Merchant rules, plus six doors on every row |
| 10 | Server administration | Backups, updates, audit log, sessions, bank sync, AI, notification delivery |

### Root causes

**A. Nothing has a rank.** A new feature became a rail entry, a dashboard card, a menu option and a help chapter. Nothing was demoted to make room. The code now guards this: the navigation file records that a test pins Help as the last rail entry and another test requires a help section per rail entry, and that an earlier proposal to move Help was refused for that reason (`src/components/app-shell/nav.ts:147-153`).

**B. Built by feature, not by task.** The same real thing sits under several roofs. Section 2 lists them.

**C. The app asks instead of deciding.** Six queues, six sets of verbs: Accept, Confirm, Check, Dismiss, That's fine, Mark, Reconcile, Close. A published finance app files what it can, shows what it did on the row, and lets you correct it.

**D. Words patch the structure.** Eleven pages open with a "What is this page for?" panel. Help is about 7,600 words. Cards carry two or three sentences of explanation. When a screen needs a paragraph, the screen is the problem.

**E. A row has no home.** See section 4.

### Where the owner is not quite right

- **It is not ten apps to look at.** Type, colour, spacing and money formatting are consistent everywhere. That consistency hides the problem: everything looks equally important.
- **The cure is not mainly deleting features.** Most can stay if they stop asking for attention and stop owning a top-level place. Deleting alone would leave the same structure with holes in it.
- **The three-dot menu is a symptom.** It filled up because there was nowhere else to put a per-transaction feature.

### Did earlier reviews see this?

Yes, and the same root problem survived them. The September critiques found "ten undifferentiated doors" in the rail, "thirteen equal cards in one column" on the dashboard, "five nouns for one destination" and "about 11 ungrouped kebab items". Each was answered at the level of one component: group labels in the rail, a tinted band on the dashboard, a rename. Since then the rail went from 10 to 12, the dashboard from 13 blocks to 20, the menu from 11 to 13.

---

## 2. The concept map

A user must learn about 25 screens (12 rail entries, 9 Settings pages, an item page, three add forms) and roughly 13 ideas. Most ideas have several names.

### One idea, several names

| Idea | Names on screen, and where |
|---|---|
| Rows waiting for a decision | "Review" (rail) · "Needs review" (page title and filter pill) · "43 transactions need review" (Dashboard) · "0/43 confirmed" · "Suggested" (tab) · "set by guess" and "guessed General (margin 0.86)" (row) · "Guesses" (SET BY filter) · "Accept all suggestions (28)" · "Accept General" (menu) · "File all 14" (by merchant) · "Check" and "Confirm every group" (rule card) |
| No category | "Uncategorized" (pickers, Category filter, Reports) · "Not categorized yet" (Dashboard, Budgets) · "Not categorized" (Review tab) · "Nothing yet" (SET BY filter) · "Uncategorized only" (tick box) · "Choose for this one…" (Review picker) |
| Nobody in particular | "Household" (row picker) · "Household/unattributed" (bulk bar, Reports) · "Joint" (accounts) · "Shared" (goals) |
| Whose it is | "Person" (transactions) · "Owner" (items, goals, accounts) · "Attribute" (bulk button) |
| A remembered decision | "rule" · "Merchant rules" · "create rules" (bulk bar) · "Remember for future X rows" (by merchant) · "Also file X this way from now on" (Budgets dialog) · "learned an exact rule" (transfer message) · "Payment matching, Add rule" (item page) · "Always ask" · "person rule" · "Preset rules" |
| A charge that comes back | "Recurring" (rail) · "Recurring charges" (page) · "Known / Looks / Forming / Late" · "Subscription", "Contract", "Bill" (item kinds) · "Recorded billing" (Dashboard and list page) · "Coming up" and "Coming due" (two Dashboard cards; Streambox is in both) · "Expected" · "installment" |
| Things on file | "Loans & Coverage" (rail) · `/warranties` (address) · "Everything tracked (7)" · "Add item" · "Save warranty" (button on the add form before a type is chosen, `desk-10-add-item-full.png`) · "Item types" · "recorded items" · "Track" (Recurring) |
| A bank's file layout | "import profile" · "mapping" · "Add a bank" · "Settings → Managers" (a page name that no longer exists on screen) |
| Tying a payment to a debt | "Assign to loan…" · "Assign to bill…" · "Unassign from" · "Linked transactions" · "Unlink" · "Record payment" · "Record a payment…" · "Mark paid" · "Payment matching" |
| Checking a balance | "Reconcile to a statement…" · "Not checked since September 2026" · "balance recorded" · "Update account" |
| A spending cap | "budget" · "limit" · "No limit" · "No budget" · "Set limits" · "Edit limits" · "budgeted" |
| What is left | "Net this month" · "Saved this month" (same figure, two tiles) · "kept" · "left" |
| Taking something away | Delete · Remove · Archive · Deactivate · Dismiss · Discard · Clear |

### One name, several ideas

- **Household** means "everyone" on the Dashboard pills and "nobody in particular" in the row picker.
- **Rule** means a merchant rule, a payment-matching rule on an item, or a person rule.
- **Recurring** means a pattern the app detected, a mark the user set, or a subscription item typed in by hand.
- **Type** means a household's own list of item types; **Kind** is the five behaviours behind them. The add form asks for Type.
- **Balance** means an account balance, a loan's stored balance, or "Owing today".
- **Close** means the month-close button on Import, and also the month simply ending ("Provisional until the month closes", Budgets).
- **Accounts** means bank accounts, and also sign-ins ("Household: 3 accounts." on Users).
- **Import** is a page, and also the button for loading a rules pack and a profile pack.

### One real thing, several places

A monthly charge such as a streaming subscription can appear as: an item under Loans & Coverage, a row on Recurring, a line on Insights, a line in "Coming up", a line in "Coming due", part of "Recorded billing", and a rule under Merchant rules. Each place has its own actions.

---

## 3. The core flows, counted

### First-time setup (walked on an empty install)

| Step | What happens | Decisions |
|---|---|---|
| 1 | Create the first account: setup token from the server log, name, username, password | 4 fields |
| 2 | Add bank accounts (optional): name, type, owner per row | 3 per account |
| 3 | Dashboard: a "Getting started" card with 2 steps, above seven empty tiles and cards and a "No backup yet" warning | none |
| 4 | Import: drop a file. It is listed as "Needs you". Press "Set it up" | 1 |
| 5 | Choose the account. It is not pre-chosen even when there is only one (`src/app/(app)/import/import-client.tsx:995`). Check the profile (7 built in). Press Preview | 2 |
| 6 | The preview opens with the whole column editor expanded (11 controls) and "1 rows could not be parsed" (the header line) | read |
| 7 | "Import 5 transactions". Result: "5 added, 0 duplicates skipped, 1 errors, 5 need review. Go to the review queue" | 1 |
| 8 | Review: pick a category for each row | 1 per row |

Five pages and about 12 clicks before the first row has a category. **Where it breaks:** the empty dashboard shows seven boxes of zeros; the import asks a question it could answer; a header line is reported as an error; nothing afterwards says "now set a budget".

### The monthly loop (admin)

| Stage | Where | What it asks |
|---|---|---|
| Get transactions in | Import | Scroll past the month-close card first. One file at a time when the app cannot tell the account. |
| Fix what is wrong | Review | 43 rows |
| | Dashboard, "Rules categorized these on import" | 4 imports, 420 rows, "Check" or "Dismiss" |
| | Insights, "Make your numbers sharper" | 11 merchants, "Mark recurring" or "Not recurring" |
| | Dashboard, "Needs a look" | 3 charges, "Look" or "That's fine" |
| | Loan pages | 2 loans "Not checked since September 2026" |
| See how we are doing | Dashboard (3.8 screens), Budgets | read |
| Close the month | Import, top of page | "Close November 2026 and send the summary" |

Seven places and, on this household, 64 sign-offs. **Where it breaks:** there is no single list of what is left to do. Each queue has to be found. The Review queue is the only one with a count in the rail.

I tested one file at a time. Several files at once and OFX files were not tested.

### "Can we afford this? How are we doing?" at a glance

On the first screen (`desk-01-dashboard-fold.png`) the first figure starts 440 pixels down, after the greeting, a backup warning, a help panel and a review banner. The figure is "Spent this month". What is *left* is not on the first screen. The nearest answers are "Net this month" in the second row, "Budgets have -$99.14 left this month" in the footer of a card two screens down, and cash on hand inside the small print of "Cash runway". The reader has to find three numbers and subtract.

### Correcting one wrong category

On Transactions it is one pick, saved at once (`recat-after.png`). That is good. But six controls do this job, one of them in two ways, and they disagree about whether the app remembers:

| Where | Control | Remembers for next time? |
|---|---|---|
| Transactions row | Picker | Never |
| Review row | The same picker, labelled "This transaction only" | Always, against its label (section 6, defect 4) |
| Review row | Tick button (no label) | Always, without saying so |
| Review, by merchant | "File all N" | Tick box, on by default |
| Bulk bar | "Categorize" | Tick box "create rules", on by default |
| Budgets, category sheet, row, "Change category…" | Dialog | Three clear choices |
| Row menu | "Apply this category to every…", "Create a rule…", "Always ask…" | Always |

From Budgets the path is six clicks: card, View breakdown, View transactions, row, Change category…, Save.

### Adding or paying a bill, subscription or loan

**Adding:** Loans & Coverage, Add item, pick a Type from the household's own list, and the form changes shape. A loan asks for up to 12 fields, including one of six ways the rate is charged. A subscription the app has already detected still has to be typed in, unless the user finds "Track" in a row menu on Recurring.

**Paying a bill, four ways with three verbs:** "Record payment" on the Dashboard (writes a real transaction at once, no question asked); the installment's three-dot menu on the item page ("Record payment" or "Mark paid"); "Assign to bill…" in a transaction's menu; or a payment-matching rule set on the item. A loan payment has the same four routes.

### A non-admin member opening the app

The kid's view (`desk-riley-*.png`) has 9 rail entries. The first page tells a child with no income "Spending outran income" and "0 of the last 12 months ended with money kept, so this is a run rather than a one-off. The budgets below are where that gets addressed." Budgets shows four action buttons over eight empty category cards. Loans & Coverage offers "Add item". Insights asks the kid to mark merchants recurring. The row menu has 9 options; one fails when pressed and one changes the household's rules (section 6).

An adult member who sees the whole household was not captured. From the code they get the admin's pages minus the admin cards in Settings.

---

## 4. The three-dot menus and other hidden options

### 4.1 Inventory

All menus use one component (`src/components/ui/RowMenu.tsx`). "Opened" means I opened that variant in the running app. "Read" means I only read the code.

**A. Transaction row** (the table row, the phone card and the Review card share it: `src/app/(app)/transactions/transactions-client.tsx:1490-1658`). Screenshots `menu-tx-2.png`, `menu-review-0.png`, `ph-rowmenu.png`.

| # | Label | Arrived | Shown when | What happens |
|---|---|---|---|---|
| 1 | Rename… | v1.11.0 | always | Dialog. A choice inside can create a rename rule |
| 2 | Note… | v1.13.0 | always | Dialog |
| 3 | Show all from this merchant | v1.31.0 | always | Leaves for a filtered list |
| 4 | Mark as transfer / Not a transfer | v1.2.0 | always | Acts at once. Writes a rule. No confirm, no undo |
| 5 | Mark recurring / Unmark recurring / Clear "not recurring" | v1.54.0 | not on transfers | Acts at once |
| 6 | Split… | v1.11.0 | not on transfers | Dialog |
| 7 | Add to Loans & Coverage… | v1.49.0 | not on transfers | Leaves for the add form |
| 8 | Unassign from *item* | | once per linked item | Browser confirm |
| 9 | Assign to loan… | v1.3.1 | not on transfers | Dialog, can also create a loan |
| 10 | Assign to bill… | v1.38.0 | a bill has something unpaid | Dialog |
| 11 | Create a rule… | v1.39.0 | not transfers, not the kid | Dialog with amount range and person |
| 12 | Always ask for rows like this… | v1.56.0 | not transfers, not the kid | Dialog |
| 13 | Delete transaction | v1.38.0, imported rows v1.61.0 | by permission | Browser confirm. Permanent |
| 14 | Accept *category* | | Review, guessed rows | Acts at once. Writes a rule |
| 15 | Apply a category to all N matching… / Apply this category to every "MERCHANT"… | v1.14.2 | Review when N > 1; always elsewhere | Dialog. Writes a rule. Has Undo |

The order above is the order in the code and on screen.

Counts: normal row 13, Review row with a guess 14, transfer row 6, kid's row 9. Opened: normal, transfer, Review with and without a guess, kid. Read only: rows linked to a loan, rows already marked recurring, hand-entered rows, merchants under an Always ask rule.

**B. Budgets, a row in a category's transaction sheet** (`budgets-client.tsx:556-618`). The whole row is the button. Change category… · Split… (or Edit split…) · More in Transactions. Opened.

**C. Budgets, section header** (`src/components/ui/HeaderActions.tsx:52`). Four buttons on desktop, an "Actions" menu on a phone: Copy previous month · Apply all suggestions · Expand all · Edit limits. The set repeats for the household and for each person: 16 buttons on the test page. Opened on a phone.

**D. Merchant rules row** (`merchant-rules-client.tsx:1169-1242`). Edit · Apply now (N would affect) · Send matching rows back to review (N) · Disable or Enable · Delete rule · Delete rule and clear from transactions. Five on a category rule (opened); the others depend on the rule's kind (read).

**E. Bank accounts card.** Update account · Deactivate or Reactivate. Opened.

**F. Users row.** Deactivate or Reactivate · Reset password… · Reset MFA. Opened.

**G. Recurring row** (`src/lib/recurring-view.ts:107-122`). Mark recurring · Not recurring · Track, or "Open *item*" in place of Track. A merchant the user marked gets Unmark · Track (read; none in the test data). All 15 rows opened.

**H. Installment row on a bill** (`warranty-detail-client.tsx:1103-1140`). Record payment · Mark paid · Remove; a paid one gets Unmark · Remove. Opened unpaid.

**I. Linked transaction on an item page** (`:1265`). Unlink. A menu of one, which the component's own notes rule out (`HeaderActions.tsx:47`). Read.

**Other places actions hide**

| Place | What is in it |
|---|---|
| Transactions bulk bar, appears when a row is ticked (`tx-bulk.png`) | Category box · "create rules" tick · Categorize · person picker · Attribute · Mark transfer · Mark recurring · Assign to loan… · Note… The person picker floats on its own line |
| Transactions funnel button (`tx-filter-open.png`) | Account · Category · Person · Dates · Uncategorized only · Filter. This sits under four rows of filters that are always shown |
| Review tick button | No label. It writes a rule |
| Review "By merchant" view, and "Confirm every group" after "Check" | Two more ways to clear rows |
| Badges that are buttons | The rename badges and the note mark on a row open dialogs |
| Dashboard header | "Add a transaction" (opens a form in the page, pushing everything down) · "Send me a summary…" (dialog) |
| Loan page | Record a payment… · Reconcile to a statement… · Show the full ledger · Download as a spreadsheet · interest lines that expand · Payment matching, Add rule · Add receipt · Edit · Delete item |
| Merchant rules page | New rule · Re-run rules · bulk bar (Disable, Enable, Delete selected) · Preset rules, Install · Share rules: export and import |
| Import | "Show history" holds Undo for an import · "Add a bank" |

### 4.2 Each option, judged

For the transaction row, where the problem is.

| Option | Plain meaning | Does the label say it? | Also exists as | Belongs on a row? |
|---|---|---|---|---|
| Rename… | Show a friendlier name | Yes | Rename rules in Settings | Yes, as a field |
| Note… | Attach a note | Yes | Bulk bar; note mark on the row | Yes, as a field |
| Show all from this merchant | Filter the list | Yes | Merchant links on Dashboard and Reports; search | Yes |
| Mark as transfer | Stop counting this as spending, now and for every future row from this merchant | **No.** It does not say a rule is written | Bulk bar "Mark transfer"; tick box in the loan dialog; Transfer rules | Yes, as a switch that says what it does |
| Mark recurring | Tell the month forecast this merchant bills every month | Partly. It is about the merchant, not the row | Insights; Recurring; bulk bar; rule kinds | No. It is a fact about the merchant |
| Split… | Divide across categories or people | Yes | Budgets sheet | Yes |
| Add to Loans & Coverage… | Create an item from this row | Vague. Which of five kinds? | "Track" on Recurring, same destination, different word | As one "part of" picker |
| Unassign from … | Remove the link | Yes | "Unlink" on the item page | Same picker |
| Assign to loan… | Count this as a loan payment | Yes | Bulk bar; "Record a payment…"; payment rules | Same picker |
| Assign to bill… | Mark a bill paid by this row | Yes | "Record payment", "Mark paid", payment rules | Same picker |
| Create a rule… | Rule limited by amount, and/or person | No. Four other options also create rules | Settings, New rule | As "more options" under the category |
| Always ask for rows like this… | Never file this merchant automatically | Yes, though long | Budgets dialog; Settings | Same place |
| Delete transaction | Remove for good | Yes | | Yes, last, behind a real dialog |
| Accept *category* | Agree with the guess and remember it | It does not say it remembers | The tick on the card | As a labelled button on the row, not in a menu |
| Apply … to every … | Set one category for all rows of a merchant and remember it | Yes | "File all N" by merchant; bulk bar | In the To sort view, not on every row |

Six of the 13 write a household rule (4, 5, 11, 12, 15, and 1 by choice). Four are doors to Loans & Coverage (7 to 10).

### 4.3 What is bolted on

- **The menu is in build order.** Nothing is grouped. "Delete transaction" carries a note saying destructive items go last (`transactions-client.tsx:1616`), and two later options sit below it.
- **"Mark recurring" (v1.54.0)** is an Insights idea placed on every transaction.
- **"Create a rule…" (v1.39.0)** answers one case, two insurance policies from one company. "Always ask…" (v1.56.0) answers another, e-transfers. Each got a top-level option rather than a place inside the category choice.
- **"Track" (v1.55.0) and "Add to Loans & Coverage…" (v1.49.0)** go to the same form under two names (`recurring-view.ts:116`, `transactions-client.tsx:1550`).
- **"Mark recurring" is offered on merchants already shown as Known** because an item covers them (`recurring-view.ts:119-121`).
- **"More in Transactions" (v1.57.0)** on Budgets admits the real menu is elsewhere.
- **"Delete rule" and "Delete rule and clear from transactions" (v1.24.0)** are one decision split into two options.
- **"Send matching rows back to review (N)" (v1.56.1)** is a repair tool for one rule kind.

### 4.4 Consistency

- **Same act, different words:** Unassign and Unlink. Unmark recurring, Unmark, and Clear "not recurring". Record payment, Mark paid and Assign to bill.
- **The "…" rule** (three dots means a dialog follows) is kept on the transaction menu and broken elsewhere: "Edit", "Update account", "Delete rule" and "Reset MFA" all open something.
- **Where the dangerous option sits:** 12th of 13 or 14 on transactions, with one or two below it. Last on rules, accounts and installments. First on Users. None is coloured or separated.
- **What warns:** a browser pop-up for Delete, Unassign, Remove and Send back. A proper dialog for deleting a rule and deactivating a user. Nothing for Mark as transfer (writes a rule), Accept (writes a rule), the Review picker (writes a rule), Mark recurring, Deactivate account, Unlink, Mark paid, and "Record payment" (writes a real transaction).
- **Undo** exists only for bulk actions and "Apply to every". Not for anything done to one row.
- **Four options leave the page** without saying so: Show all from this merchant, Add to Loans & Coverage…, Track or Open, More in Transactions.
- **On a phone** the 14-option menu is 668 pixels tall on an 844-pixel screen and covers the row it belongs to (`ph-rowmenu.png`).

### 4.5 The menus I would ship

**Transaction row: no three-dot menu on the row.** Clicking a row opens its panel (section 7.4). The panel has a "More" menu with three options, in this order:

1. Split…
2. Show all from *Merchant*
3. Delete… (red, after a divider, with its own dialog)

Where the other twelve go:

| Today | Goes to |
|---|---|
| Rename… | The name at the top of the panel, click to edit, with "use this name for every *Merchant*" |
| Note… | Note field in the panel |
| Mark as transfer / Not a transfer | "Kind" switch in the panel: Spending or Transfer. It has the same "Next time" setting as the category (section 13) |
| Mark recurring and its two reverses | Off the row. Decided once per merchant on Bills & loans |
| Add to Loans & Coverage… · Assign to loan… · Assign to bill… · Unassign from … | One "Part of" picker in the panel: None, each bill, each loan, "New…" |
| Create a rule… | "More options" under the category in the panel: only when the amount is about this much; set the person too |
| Always ask for rows like this… | The "Next time" setting beside the category: "Ask me". One tap, for the whole store, with no text to edit (section 13) |
| Accept *category* | A labelled "Accept" button on the row in Review |
| Apply a category to all N matching… | "File all N" on the merchant group in Review. Elsewhere, "Next time: File as *Category*" |

**Interim menu for the current app** (step 4 of the path, before the panel exists). Not built: the owner chose one release (note at the top of section 9). Kept here for the record. Eight options in three groups:

1. Rename…
2. Note…
3. Split…
4. Mark as transfer
5. Link to a bill or loan… (one dialog replacing 7, 8, 9 and 10)
6. Remember for *Merchant*… (one dialog replacing 11, 12 and 15; the Budgets dialog already has the right three choices)
7. Show all from *Merchant*
8. Delete… (last, red, divided)

**The other menus**

| Menu | Ship | Dropped options go to |
|---|---|---|
| Budgets sheet row | No menu. The row opens the transaction panel | Change category, Split and More all live in the panel |
| Budgets header | One button: "Edit budget". In edit mode: "Use all suggested" | "Copy previous month": deleted, limits already carry forward (section 6). "Expand all": deleted, rows expand one by one |
| Rule row | Edit… · Turn off / Turn on · Delete… | "Apply now": a tick in the Edit dialog. "Send back": inside Edit for that rule kind. The two deletes: one dialog with a tick "also undo what it did to N transactions" |
| Account | Edit… · Hide account / Show account | |
| Person | Edit… · Deactivate… (last) | Reset password and Reset two-step sign-in move inside Edit |
| Recurring row | No menu. A detected charge shows two buttons, "Keep" and "Not a bill". A kept one opens its own page | |
| Installment | A "Mark paid" button on the row, and "Edit…" | Record payment and Mark paid become one small dialog: paid on, from which account, add the transaction (ticked). Remove moves into Edit |
| Linked transaction | A plain "Unlink" button | |
| Bulk bar | Category · "Next time" · Person · Apply · More (Mark as transfer, Add note) | Mark recurring and Assign to loan leave the bar |

| Menu | Options now | Target |
|---|---|---|
| Transaction row | 13 (14 in Review, 6 on a transfer) | 0 on the row, 3 in the panel (8 in the interim) |
| Budgets sheet row | 3 | 0 |
| Budgets header | 4 per section, 16 on the test page | 1 per page |
| Rule row | 5 or 6 | 3 |
| Account | 2 | 2, renamed |
| Person | 3 | 2 |
| Recurring row | 3 | 0, two visible buttons |
| Installment | 3 | 0, one visible button and Edit |
| Linked transaction | 1 | 0, a plain button |
| Bulk bar | 7 controls | 5 |

---

## 5. Page by page

| Page | Its one purpose | Earns its place | Cut, move or merge | Verdict |
|---|---|---|---|---|
| Dashboard | How is this month going | Spent hero, budgets, coming up | 20 blocks over 3.8 screens. "Saved this month" repeats "Net this month". "Coming due" overlaps "Coming up". "Recorded billing", "Cash runway", both charts and "Top merchants" belong on Reports. The rule-check card should go | **Rebuild as Home** |
| Transactions | Every row, and fixing one | Instant category picker, search | Five filter rows before the first row. Category filter appears twice. "Quick add" card. The menu | **Keep, rebuild the row** |
| Review | Rows that need a category | The "By merchant" view is the best screen in the app | Not a separate place. Make "By merchant" the default | **Merge into Transactions as "To sort"** |
| Import | Get a statement in | Preview before writing, duplicate check, undo | Not a place, an action. The month-close card pushes the drop zone 2.4 screens down (`desk-04-import-full.png`). Two modes with two descriptions | **Demote to a button and a flow** |
| Add a bank (wizard) | Teach a new file layout | Needed for unlisted banks | Reach it only from "Columns look wrong?" | **Hide until needed** |
| Budgets | Plan against actual | Suggested amounts from the household's own history | 24 buttons. Cards say "No limit" while their children have limits. Personal sections repeat the header three times. Savings target sits above the budget | **Keep, rebuild as rows** |
| Goals, New goal | Savings targets and pace | Clear cards | A contribution form always open on each card | **Merge into Budget as a tab** |
| Loans & Coverage (list) | Everything with a date or a debt | Search that reads receipts | Five different things in one table with one "Type" column | **Split into Bills, Loans, Warranties** |
| Loan page | What we owe and why | Owing today, honest estimates | Two different "owed" figures. Ledger shown by default. Five cards | **Keep, fold the ledger away** |
| Warranty, subscription, bill page | One item's facts | Installments on bills | "Linked transactions", "Payment matching" and "Receipts" cards shown empty on every kind | **Keep, trim** |
| Add item | Create any of five kinds | Receipt first fills the form | One form that changes shape. "Save warranty" before a type is chosen | **Replace with three short forms** |
| Reports | The past, over any range | Every figure links to its rows | 12 cards, 7.5 screens. "Category baselines" ignores the filter above it | **Keep, cut to 5** |
| Insights | Charges that stand out | The price-rise finding | Half of it is a to-do list for recurring marks | **Remove. Findings go to Home and Bills** |
| Recurring | Merchants that bill on a rhythm | The monthly total, "next expected" | Nine columns. Duplicates subscriptions | **Merge into Bills** |
| Settings (root) | Your account, and the household's setup | Clear cards | The whole release history is printed at the bottom. Update and About cards for every admin visit | **Regroup into You, Household, System** |
| Users | Who can sign in and what they see | Person without a login | Rename to People | **Keep** |
| Item types | The household's own type names | Nothing a user needs | The add form can ask for the kind directly | **Remove** |
| Bank accounts | Accounts and their balances | Balances and last update | Balances are household facts, hidden in Settings | **Keep; show balances on Home** |
| Categories and import profiles | Two unrelated lists | Categories | Split. Profiles and the sharing pack go to Advanced | **Split** |
| Merchant rules | See and fix what the app remembers | Search, "affects N" | Preset pack and sharing take half the page | **Keep; packs to Advanced** |
| Notifications | Where and what to send | Step-by-step setup | Channel setup is a one-time admin job; preferences are personal | **Split between You and System** |
| Backups | Keep and restore the data | Restore from a file | The long paragraph | **Keep** |
| Connections | Optional bank sync | | Titled "Connections (SimpleFIN)" but also holds Local AI | **Move to Advanced** |
| Audit log | Who deleted what | | | **Move to Advanced** |
| Help | How to use the app | The monthly routine section | 7,600 words. One chapter per page | **Demote to the account menu and shrink** |
| Setup (2 steps) | First account, first bank accounts | Short | Should end by importing the first statement | **Keep, add a third step** |
| Login, change password | | | Not reviewed | |

---

## 6. Logic that surprises

Each item says whether it is a defect, a design choice, or a side effect of the test data.

### Defects confirmed

1. **A kid's account can change the household's rules.** A member who sees only their own money can press "Mark as transfer" on their own row. The app answers "Marked as a transfer and learned an exact rule", and a new Transfer rule appears in the admin's list. Future charges from that merchant stop counting as spending for everyone. Done live as the kid on SNACK SHACK. "Create a rule…" is hidden from the same person because rules are household-wide; this one is not. `transactions-client.tsx:1539-1544`, `src/app/(app)/transactions/actions.ts:472-497`, `src/lib/categorize/engine.ts:1585`.
2. **The kid is offered an option that always fails.** "Apply this category to every …" is shown, and the server answers "Review is not available on this account." `transactions-client.tsx:1651`, `actions.ts:444`.
3. **Two cards on the Dashboard disagree.** The top band shows "$4,536.14 of $4,437.00 budgeted" with a red bar. The budgets card below says "All within their limits" and "No budget" on every row. The band adds up limits set on sub-categories; the card counts only top-level rows. `src/app/(app)/dashboard/page.tsx:385-387` and `:911-916`, `src/lib/budgets.ts:971-997`. Budgets has the same split: a card says "No limit" while its children are over.
4. **One picker, two behaviours, and the label is wrong where it matters.** On Transactions, picking a category changes that row and remembers nothing. On the Review tab the same picker is labelled "This transaction only", its empty choice reads "Choose for this one…", and it writes a household rule for the merchant. Done live: picking Shopping for SQ *RIVERSIDE MARKET in Review added the rule "SQ *RIVERSIDE MARKET, exact, Shopping" to the rules list. The label is at `transactions-client.tsx:2472`; the same control sends the "remember" flag in Review only at `:2487`; the server acts on it at `actions.ts:311-327`. Help states the Review behaviour as if it held everywhere: a rule is "created for you every time you accept or correct a guess" (`src/app/(app)/help/content.tsx:230`, `:920`). The unlabelled tick beside the picker also writes a rule (`actions.ts:380`).
5. **The month-close card has no limit and sits above the Import page title.** It lists every finished month that was never closed, back to the first transaction (`src/lib/month-close.ts:142-163`, `src/app/(app)/import/page.tsx:114`). A household that loads a year of history on day one gets twelve "Close … and send the summary" buttons above the drop zone, and each one sends a summary for a past month. The count of 13 in the screenshot comes from the test data; the behaviour is the app's.
6. **Copy points at a page name that is not on screen.** "Settings → Managers" and "Settings and Managers" appear in seven places (`import-client.tsx:870`, `reports-client.tsx:280`, `:547`, `:875`, `:881`, `src/components/YearInReviewCard.tsx:100`, `:107`). The page is titled "Categories and import profiles".
7. **"Delete transaction" is not last** in its menu, against the rule written beside it (`transactions-client.tsx:1616-1655`).

### Smaller faults

- "$260.79 not categorized yet" on the Dashboard links to the whole queue of 43, not the 5 rows it counts (`dashboard/page.tsx:603`). The same figure on Budgets links to the right 5.
- The view that link opens shows three controls for one idea in three states: the "Not categorized" tab on, the Category filter set to "Uncategorized", and the "Uncategorized only" box unticked (`bud-categorize.png`).
- The kid's first page lectures a person with no income about a run of months without savings (`dashboard/page.tsx:1213-1228`).
- "Connections (SimpleFIN)" also holds Local AI (`src/app/(app)/settings/page.tsx:49`).

### Working as designed, but surprising

- **Two pages count recurring charges differently.** Dashboard: "Counting no recurring charges". Insights: "Known recurring: 4 merchants, about $2,670.99 a month". The forecast counts only merchants the user marked and bills due this month (`src/lib/month-checkin.ts:257`); Insights also counts merchants an item covers.
- **Three monthly figures for the same kind of thing:** "Recorded billing $113.99 a month", "Coming up $1,093.99" and "Known recurring about $2,670.99 a month".
- **A correction is remembered on one tab and not on the other.** The same pick teaches a rule in Review and nothing in Transactions. See defect 4.
- **Six ways to remember, three defaults.** Section 3.
- **Limits carry forward, yet there is a "Copy previous month" button.** A limit applies to its month and every later one (`budgets.ts:100-103`). The button rewrites amounts that already apply. It only matters after this month was edited, and the label does not say so.
- **"Close" a month means "send the summary".** It locks nothing. Budgets says "Provisional until the month closes", which means the calendar.
- **"Record payment" on the Dashboard writes a real transaction with one press** and no dialog.
- **Rules are checked twice.** Rows a rule filed are then queued for the admin to "Check". If rules are trusted, the queue is noise. If not, they should not file.
- **"Mark recurring" is offered for a merchant already listed as Known.**
- **"Household" in the person picker means "nobody"**, and choosing it on purpose changes how future imports are assigned.

### Side effects of the test data, not faults

- The loan page shows "Owing today $373,959.10" and, lower down, "$364,800.00 still owed". The gap is large because the test loans have no payments linked. But the two lines do use different figures by design: the first is the running ledger, the second the last balance typed in (`warranty-detail-client.tsx:149-154`). They will differ between statements on a real loan too. The September critique raised this ("one balance, six statements"); one restatement is still there.
- "Heading for $4,817.58 by Dec 31" equals "Spent $4,817.58". Likely because the test data has no spending after the 27th of any month. Not checked further.
- Rows dated 2025 at the top of Review, the net-worth drop, the same file name on every import, "Laptop" as the dishwasher's type.

---

## 7. The target

### 7.1 Redesign or simplify?

**Redesign the front: the navigation, five screens, the transaction editor and the words. Keep the engine and the visual style.** It is not a rewrite and needs no new data model.

Why cutting and merging is not enough:

- Merging pages without a new model makes longer pages. Dashboard and Reports already show that.
- Six editors for one transaction and six queues survive any amount of trimming. They need one replacement each.
- The page list follows the release history. A published app's page list follows the questions people ask: where are we, what happened, what is the plan, what is coming, what was the trend.

**What survives untouched underneath:** file reading and bank formats, duplicate checks and import undo, the rules engine with amount ranges and "always ask", the guesser, transfer pairing, splits, budget carry-forward and rollover and suggestions, the month forecast, goals, recurring detection, bills and installments, the loan ledger and reconciliation, receipt reading, notifications, backups and restore, sign-in and the per-person view, bank sync, local AI.

**Small changes underneath:**

1. Server checks so a self-only member cannot write a rule.
2. Month close becomes automatic.
3. Detected charges with a steady amount count as recurring without being asked (owner decision 6).
4. A "left to spend" figure, built from parts that already exist: expected income, spent so far, bills still due, the savings target.
5. The add forms set the kind directly; the item-types list is no longer asked for.

### 7.2 The bar, in concrete terms

| Test | Target |
|---|---|
| What a new user understands in the first minute | "We have $2,339 left this month. Four things need me." |
| Top-level places | Five. The same five on a phone, as a bar at the bottom |
| One main action per screen | Home: clear the to-do list. Transactions: sort. Budget: edit budget. Bills & loans: mark paid. Reports: pick a range |
| Hidden until needed | Filters, column editor, amount rules, loan ledger, sharing packs, AI, audit log, bank sync, updates |
| What the app does by itself | Files rows from stores a person has already settled, without asking for a check. Shows a name it has never seen once, with a category filled in. Remembers a correction by default, except at stores set to "Ask me" (section 13). Pairs transfers. Counts steady repeating charges. Closes the month. Pre-picks the account on import. Estimates loan interest and asks for a balance a few times a year, not monthly |
| Phone | Bottom bar, a full-screen sheet for a row, filters behind one button, the first row within a quarter of the screen, no menu taller than five options |
| Words | One name per idea (7.9). No sentence on a card unless a number needs it. No per-page help panel |

For reference, from memory and not checked for this review: the well-known consumer finance apps use five to eight top-level places, open on one headline number with a short list under it, open a transaction as one detail sheet, and treat detected subscriptions as a "recurring" list the user confirms once. The target follows those patterns.

### 7.3 Navigation

**Admin and adult members:** Home · Transactions · Budget · Bills & loans · Reports. Settings and Help sit in the account menu on a phone and at the foot of the rail on desktop. The count badge moves to Transactions.

**Kid (sees only their own):** Home · Transactions.

| Old place | New home |
|---|---|
| Dashboard | Home |
| Transactions | Transactions, "All" tab |
| Review | Transactions, "To sort" tab |
| Import | "Add" button on Transactions and a to-do line on Home |
| Budgets | Budget, "Spending" tab |
| Goals | Budget, "Goals" tab; two bars on Home |
| Loans & Coverage | Bills & loans, three tabs |
| Insights | Gone. Price rises and odd charges become to-do lines on Home and tags in Bills |
| Recurring | Bills & loans, "Bills" tab |
| Reports | Reports, five cards |
| Settings | Settings, three groups |
| Help | Account menu |

### 7.4 Wireframes

Figures are from the invented household. "Left to spend" is expected income less spent, less bills still due, less the savings target.

**Home, desktop**

```
+----------------+--------------------------------------------------------------------+
| Budget Tracker |  December 2026  < >                    Everyone v       (A) Alex v |
|                +--------------------------------------------------------------------+
| > Home         |  LEFT TO SPEND THIS MONTH                                          |
|   Transactions 43                                                                   |
|   Budget       |  $2,339                                                            |
|   Bills & loans|  In $8,420  -  Out $4,818  -  Still due $0  -  Savings $1,263      |
|   Reports      |  [##################------]  4 days left. About the same as Nov.   |
|                |                                                                    |
|                |  TO DO                                       | ACCOUNTS            |
|                |  43 transactions to sort        [Sort them]  | Chequing     $6,328 |
|                |  Visa, Mastercard: nothing since             | Savings     $14,800 |
|                |    Nov 27                       [Import]     | Visa        -$1,307 |
|                |  Property tax $980 due Jan 17   [Mark paid]  | Mastercard    -$867 |
|                |  Streambox went up, $18.99 to                | as of Dec 1         |
|                |    $21.99                       [OK]         |                     |
|                |                                              | GOALS               |
|                |  BUDGET                    All categories >  | Emergency fund  36% |
|                |  Restaurants [##########] $357 of $220       | Summer trip     31% |
|                |                              $137 over       |                     |
|                |  Groceries   [#########-] $784 of $850       | LOANS               |
|                |                              $66 left        | We owe $385,375   > |
|                |  5 more are on track                         |                     |
|                |                                              |                     |
|                |  COMING UP          next 30 days: $1,093.99  |                     |
|                |  Jan 1   Internet plan         $92.00        |                     |
|  Settings      |  Jan 6   Streambox             $21.99        |                     |
|  Help          |  Jan 17  Property tax         $980.00        |                     |
+----------------+--------------------------------------------------------------------+
```

Six blocks, in this order: the answer, To do, Budget (worst first, five at most), Coming up, Accounts, Goals and loans. To do holds at most five lines, each with one button. When it is empty it says "Nothing needs you". No charts on Home.

**Home, phone**

```
+------------------------------+
| December v              (A)  |
|                              |
| LEFT TO SPEND                |
| $2,339                       |
| In 8,420 · Out 4,818         |
| [############----] 4 days    |
|                              |
| TO DO                        |
| 43 to sort           [Sort]  |
| Visa: time to import [Import]|
| Property tax, Jan 17 [Paid]  |
|                              |
| BUDGET               All >   |
| Restaurants      $137 over   |
| Groceries         $66 left   |
|                              |
| COMING UP   $1,094   All >   |
| Jan 1  Internet      $92.00  |
| Jan 6  Streambox     $21.99  |
|                              |
| Accounts   $21,128 cash   >  |
| Goals      2 on the way   >  |
+------------------------------+
| Home  Trans  Budget Bills More|
+------------------------------+
```

"More" holds Reports, Settings and Help. The light and dark switch moves from the header to Settings.

**Transactions, desktop: list on the left, the chosen row on the right**

```
 Transactions                         [ Search...        ] [Filter] [+ Add v]
 ( Review 43 )  ( All )
+-----------------------------------------------------+--------------------------------+
| Dec 27  VISA CARD PAYMENT   transfer    -1,200.00   | GREENLEAF GROCERY #126    edit |
|>Dec 26  GREENLEAF GROCERY   Visa          -114.06   | -$114.06 · Dec 26 · Visa       |
|                                     [Groceries  v]  |                                |
| Dec 25  CORNER BISTRO       Mastercard     -69.98   | Category  [ Groceries      v ] |
|                                     [Restaurants v] | Next time                      |
| Dec 24  DAILY GRIND COFFEE  Visa            -6.27   |   (o) File as Groceries        |
|                                     [Coffee     v]  |   ( ) Ask me                   |
| Dec 22  NORTHWIND ONLINE    Visa           -33.91   |   More options >               |
|                                     [Choose...  v]  |                                |
| ...                                                 | Person    [ Alex v ]           |
|                                                     | Kind      (o) Spending         |
|                                                     |           ( ) Transfer between |
|                                                     |               our accounts     |
|                                                     | Part of   [ None v ]           |
|                                                     |           a bill or a loan     |
|                                                     | Note      [                  ] |
|                                                     |                                |
|                                                     | From the bank:                 |
|                                                     |   GREENLEAF GROCERY #126       |
| 1-50 of 519                                  < >    | Saved · Undo           More v  |
+-----------------------------------------------------+--------------------------------+
   More v  =  Split...  |  Show all from Greenleaf Grocery  |  ----  |  Delete...
```

Changed 2026-12-28 (section 13): the panel has no Save button, and the three "remember" choices became one setting.

- **Everything saves at once, on the row and in the panel.** The first version gave the row an instant picker and the panel a Save button: two rules for one job. Now there is one: a change is saved when it is made, the panel says "Saved", and "Undo" takes back the last change. Closing the panel loses nothing.
- **"Next time" shows what the app will do with this store**, and is changed with one tap. Changing one row's category does not change it. If this row's category differs from the store's memory, a third choice appears: "Keep filing as Groceries".
- The picker on the row stays. It changes that one row, as today.
- "More options" under "Next time" opens: only when the amount is about this much; also set the person.
- "Filter" opens one box: account, category, person, dates, kind. The four always-on filter rows go.
- "+ Add" offers "Import statements" and "Type one in".
- With nothing chosen, the panel shows the month's totals for the rows listed.

**Transactions, the "Review" tab**

This is today's "By merchant" view made the default. One merchant, one decision. The first wireframe here had a "Remember" tick and let a filed group leave the list. Both are replaced: see the desktop and phone wireframes in section 13.5, which add the "Next time" setting, the "Filed" line with Undo, and person beside category.

**Transactions, phone**

```
+------------------------------+     +------------------------------+
| Transactions      [+] [Filter]|     | < Back                  More |
| [ Search...                 ]|     | GREENLEAF GROCERY #126       |
| (Review 43) (All)            |     | -$114.06                     |
|                              |     | Dec 26 · Visa                |
| Dec 26                       |     |                              |
| GREENLEAF GROCERY   -114.06  |     | Category                     |
| Groceries · Visa             |     | [ Groceries              v ] |
|                              |     | Next time                    |
| Dec 25                       |     | (o) File as Groceries        |
| CORNER BISTRO        -69.98  |     | ( ) Ask me                   |
| Restaurants · Mastercard     |     |                              |
|                              |     | Person   [ Alex v ]          |
| Dec 24                       |     | Kind     (Spending)(Transfer)|
| DAILY GRIND COFFEE    -6.27  |     | Part of  [ None v ]          |
| Coffee · Visa                |     | Note     [                 ] |
+------------------------------+     |                              |
| Home  Trans  Budget Bills More|     | Saved                   Undo |
+------------------------------+     +------------------------------+
```

A row is two lines. A tap opens the sheet. The sheet saves each change as it is made; "Back" closes it. The first row starts about 200 pixels down; today it starts at 540 (`phone-02-transactions-fold.png`).

**Add transactions (the import flow), one screen**

```
 Add transactions
 (o) Import statements    ( ) Type one in

 [  Drop files here, or  Choose files  ]

 chequing-dec.csv   Joint Chequing    5 new, 0 already here     ready
 visa-dec.csv       Visa             42 new, 3 already here     ready
 other.csv          Which account?  [ Choose v ]                needs you
                                              Columns look wrong? >

                                          [ Import 47 transactions ]

 After:  47 added. 9 to review: 3 new merchants, 4 from stores that ask, 2 suggestions.
         38 filed as before · See them              [Review now]   Done
```

One account means it is chosen. The column editor opens only from "Columns look wrong?". A header line is skipped silently. Past imports and Undo sit behind "History".

**Budget, desktop**

```
 Budget    December 2026  < >     Everyone v                        [Edit budget]
 ( Spending )  ( Goals )

 Spent $4,536 of $4,437 planned. $99 over.       $261 has no category   [Sort]
 Saving 15% of income each month ($1,263)   change

 CATEGORY                                  SPENT     BUDGET      LEFT
 v Food          [############]           $1,179     $1,107      -$72
     Groceries   [#########---]             $784       $850       $66
     Restaurants [############]             $357       $220     -$137
     Coffee      [############]              $37        $37        $0
 > Housing       [###########-]           $2,362     $2,368        $6
 > Transport     [###########-]             $719       $712       -$7
 > Shopping      ...
   Kids                                       $0       none
```

- Rows, not cards. A parent shows the sum of its children's budgets, so a parent never says "No limit" over children that have one.
- Clicking a row lists its transactions, with the same panel as on Transactions.
- "Edit budget" turns the BUDGET column into fields, each with "suggested $1,108" and a "Use" link, and one "Use all suggested" button. "Roll over unspent" sits under each row's "more".
- Personal budgets appear under "Everyone v" only when the household has turned them on.
- On a phone each row is two lines: name and bar, then "spent of budget · left".

**Budget, Goals tab:** today's cards, with an "Add money" button in place of the always-open form.

**Bills & loans, desktop**

```
 Bills & loans                                                       [+ Add v]
 ( Bills )  ( Loans )  ( Warranties )            Add v = Bill or subscription | Loan | Warranty

 COMING UP, NEXT 30 DAYS                                            $1,093.99
 Jan 1   Internet plan     Fastnet        $92.00   monthly
 Jan 6   Streambox         Streambox      $21.99   monthly   up from $18.99
                                                             cancel by Jan 7
 Jan 17  Property tax      City Hall     $980.00             [Mark paid]

 EVERY MONTH, ABOUT $2,785
 Home mortgage        Maple Bank       $2,145.00   3rd    loan >
 Car loan             North Auto         $412.00   12th   loan >
 Shield Car Insurance                    $178.00   20th   found in your transactions
                                                          [Keep]  [Not a bill]
 Internet plan        Fastnet             $92.00   9th
 Ironworks Gym                            $55.00   22nd   found in your transactions
                                                          [Keep]  [Not a bill]
 Streambox                                $21.99   6th
```

One list for everything that comes back, whether typed in or found. A found charge is asked about once, here, with two buttons.

**Loans tab and loan page**

```
 ( Bills )  ( Loans )  ( Warranties )

 Home mortgage · Maple Bank                     Car loan · North Auto Finance
 Owing today  $373,959                          Owing today  $11,416
 [##------------------]  paid off 11%           [#########---------]  paid off 48%
 4.65% · done by May 2046                       5.99% · done by Feb 2029
 Balance last checked in September              Balance last checked in September

 ------------------------------------------------------------------------------
 < Bills & loans
 Home mortgage · Maple Bank             [Update balance]  [Record a payment]  Edit

 OWING TODAY   $373,959        [##------------------]  done by May 2046 · 4.65%

 Payments
 Dec 3    $2,145.00     interest $1,425 · off the loan $720
 Nov 3    $2,145.00     interest $1,420 · off the loan $725

 > Interest details: the ledger, how the rate is charged, past statements
 > Documents (0)
```

One "owed" figure. "Update balance" is today's reconcile. The ledger keeps working and stays folded.

**Warranties tab:** a list by expiry date. Adding one starts with the receipt photo, as today.

**Bills & loans, phone**

```
+------------------------------+
| Bills & loans            [+] |
| (Bills) (Loans) (Warranties) |
|                              |
| COMING UP          $1,093.99 |
| Jan 1   Internet     $92.00  |
| Jan 6   Streambox    $21.99  |
|         up from $18.99       |
| Jan 17  Property tax $980.00 |
|         [Mark paid]          |
|                              |
| EVERY MONTH     about $2,785 |
| Home mortgage     $2,145.00  |
| Car loan            $412.00  |
| Shield Car Ins.     $178.00  |
|   [Keep] [Not a bill]        |
+------------------------------+
| Home  Trans  Budget Bills More|
+------------------------------+
```

**Reports, desktop and phone**

```
 Reports     [ Last 6 months v ]  [ Everyone v ]                     [Export v]

 1  WHERE THE MONEY WENT       ( by category ) ( by merchant ) ( by person )
    bars, and a table beside the same period last year
 2  MONTH BY MONTH             one table, categories down, months across
 3  IN AND OUT                 bars per month, share saved
 4  NET WORTH AND DEBT         one chart
 5  THE YEAR                   in, out, kept, largest purchases, tax categories
                               [Download the year-end pack]
```

On a phone the five cards stack; each table shows its top five rows and "Show all". Every figure still links to its rows.

**Settings**

```
 Settings

 YOU         Name and password · Two-step sign-in · What I am told about
             Light or dark · Devices signed in

 HOUSEHOLD   People · Accounts · Categories · Remembered rules

 SYSTEM      Backups · Email and Telegram setup · Advanced >

             Advanced: Bank sync · Local AI · Bank file formats
                       Share rules and formats · Updates · Audit log · About
```

**The kid's Home**

```
+------------------------------+
| December v              (R)  |
|                              |
| YOU SPENT                    |
| $31.86                       |
| $37.61 by this day last month|
|                              |
| Entertainment        $20.65  |
| Food                 $11.21  |
|                              |
| GOALS                        |
| Emergency fund (shared)  36% |
+------------------------------+
|     Home        Transactions |
+------------------------------+
```

No income tile, no "net", no advice. The kid can set a category and a note on their own rows, and nothing else.

**First run:** three steps. (1) Create your sign-in. (2) Name your bank accounts. (3) Drop your first statements, on the same screen as step 2's result. It lands on "To sort". Home then shows a two-line checklist ("Set a budget", "Turn on backups") that leaves when done.

### 7.5 What Home shows, and what left it

| Block now | Target |
|---|---|
| Greeting, Add a transaction, Send me a summary | Month and person only. Add lives on Transactions. Summary lives in Settings |
| "No backup yet" line | A to-do line only when backups are failing or a week old |
| "What is this page for?" | Gone |
| Review banner | First to-do line |
| Spent this month, with five figures under it | The "left to spend" answer, with its four parts |
| Money in, Net this month | Inside the answer line |
| Saved this month | Gone (same figure as Net). The target is in the answer line |
| Net worth, Cash runway | The Accounts block; net worth on Reports |
| Recorded billing | Gone. Bills & loans shows the monthly total |
| Needs a look | To-do lines, three at most |
| Rules categorized these on import | Gone |
| Coming up, Coming due | One "Coming up" |
| Budgets table | Budget block, worst five |
| What we owe | One line under Goals |
| 12-month cashflow, cumulative saved, top merchants | Reports |
| Goals | Two bars |

### 7.6 Features I would delete or bury

| Feature | Action | What is lost |
|---|---|---|
| "Rules categorized these on import" check queue | Delete | A second look at rule-filed rows. The "filed by rule" tag and a filter remain |
| Month-close button | Delete; close automatically | Choosing the moment the monthly summary is sent |
| Insights page | Delete | A page listing every finding. The findings still surface |
| Recurring page | Merge | The nine-column table and its "Forming" group |
| Item types | Delete | Custom names such as "Appliance". A free-text label can replace them |
| "Mark recurring" on rows and in the bulk bar | Delete | Marking from a transaction. It is done once on Bills |
| "Copy previous month", "Expand all" | Delete | Nothing; limits carry forward |
| Per-page help panels | Delete | Inline explanations. Help keeps them |
| Saved this month, Recorded billing, Cash runway tiles; cumulative-saved chart | Delete | "Months covered" as a headline. It can be one line on Reports |
| Category baselines card | Delete | The medians table. The same numbers appear as "suggested" in Budget |
| "Send me a summary…" on Dashboard and Import | Move to Settings | One-press sending from two pages |
| Sharing packs, preset rule pack, Local AI, bank sync, audit log, updater, bank file formats | Move to Advanced | Nothing. One level deeper |
| Personal budgets | Hide unless turned on | Nothing for households that use them |
| The interest ledger | Fold under "Interest details" | Seeing it without a click |
| The single morphing "Add item" form | Replace with three forms | Nothing |
| Light and dark switch in the header | Move to Settings | One-tap switching |

### 7.7 What the app decides by itself

| Today it asks | Target |
|---|---|
| "Check" each import that rules filed | Nothing, for stores a person has already settled. A name never seen before is shown once in Review with the rule's category filled in (section 13, decision 14) |
| "Mark recurring" or "Not recurring", 11 times | Steady-amount charges count without asking. Others get "Keep" or "Not a bill" once, on Bills |
| "Close November and send the summary" | The summary goes out once every account has data past the month's end, or a week into the next month |
| Which account, with one account | Chosen |
| Whether to remember a correction, six different ways | One setting, "Next time", always shown beside the category. "File as…" is pre-chosen for an ordinary store, "Ask me" for a store known to sell everything (section 13) |
| "Not checked since September" on every loan, every month | One to-do line after three months |
| "No backup yet" on every Dashboard visit | A to-do line when it matters |

### 7.8 Before and after

| | Now | Target |
|---|---|---|
| Rail entries, admin | 12 | 5 (+ Settings, Help) |
| Rail entries, kid | 9 | 2 |
| Settings pages | 9 | 7 |
| Screens in total | about 25 | about 14 |
| Home blocks | 20 | 6 |
| Home length, desktop | 3.8 screens | about 1.2 |
| Reports cards | 12 | 5 |
| Transaction menu options | 13 to 14 | 0 on the row, 3 in the panel |
| Dialogs opened from a transaction row | 8 | 2 (Split, Delete) |
| Filter rows above the transaction list | 5 | 1 |
| Sign-off queues | 6 | 1 |
| Budgets page buttons | 24 | about 4 |
| "What is this page for?" panels | 11 | 0 |

### 7.9 One word per idea

| Idea | Use | Stop using |
|---|---|---|
| Rows waiting | To sort | Review, Needs review, confirmed |
| A guess | Suggested | guess, guessed, margin |
| Agreeing | Accept; "File" for several | Confirm, Check |
| No category | No category | Uncategorized, Not categorized yet, Nothing yet |
| Nobody in particular | Shared | Household, Household/unattributed, Joint |
| Everyone | Everyone | Household |
| Whose | Person | Owner, Attribute |
| A remembered decision | "Remember"; the list is "Remembered rules" | create rules, learned, teach, Merchant rules |
| What the app does with this store next time | "Next time": "File as *Category*" or "Ask me" | This transaction only, Always ask for rows like this, the Remember tick, Apply to all matching |
| A row just dealt with | "Filed", with "Undo" | Saved, Accepted, Categorized N transactions |
| Comes back each month | Bill | Recurring, Recorded billing, Contract |
| Money owed | Loan | item |
| Bank file layout | Format | profile, mapping, Managers |
| Tie to a bill or loan | "Part of"; Unlink | Assign, Unassign |
| Check a loan balance | Update balance | Reconcile |
| A spending cap | Budget | limit |
| Not spending | Transfer between our accounts | transfer, Not a transfer |
| Remove | Delete (for good); Archive (kept but hidden) | Remove, Deactivate, Dismiss, Clear, Discard |

---

## 8. Lessons borrowed from a set of work-app rules

The review also weighed a written set of UI rules made for business tools used all day by trained staff. Only some fit a home app opened a few times a month.

**Used**

| Lesson, in my words | Where it lands |
|---|---|
| Put the person's own work first; show figures as one thin row | Home: the To do list sits directly under one line of figures |
| List on the left, details on the right, in a panel that is always there. On a narrow screen the details replace the list with a Back button | Transactions, and the rows opened from Budget |
| One short action on many rows is a labelled button on the row, opening a small dialog that names the record | "Accept" in To sort; "Mark paid" on a bill; "Keep" and "Not a bill" |
| Facts to read; one Edit turns them into a form, in one fixed place | Loan, bill and warranty pages; "Edit budget" |
| Row actions open a dialog or act in the fixed panel, never in a form that appears somewhere down the page | Replaces "Add a transaction" opening inside the Dashboard, and the inline editors on Settings |
| Actions are labelled buttons, never an icon alone | The unlabelled tick in Review; the funnel |
| Button words say what you get; the same word for the same thing on every page | The word list in 7.9 |
| Hide what a role can never use; if something is off, say why and where to do it | The kid's view; defect 2 |
| Do not show a fact the data cannot answer; a count that could not be worked out is blank, not zero | The kid's income, net and savings lines; "Counting no recurring charges" |
| A capped list ends in a button, not in "and N more" text | "show all 14", "5 more are on track", "Show all" on Reports |
| On a phone, filters go behind one button and the first row appears near the top | Transactions on a phone |
| People who do a long form rarely get it in steps | Adding a loan; first run |
| In a dialog: Cancel first, the main or destructive button last, named with its verb | All dialogs, including Delete |
| A state is something that waits for somebody; if nobody can say whose turn it is, it is not a state | Collapsing six queues into one: a transaction is either "to sort" or sorted |

**Considered and rejected**

| Lesson | Why not here |
|---|---|
| A menu button that slides the side rail open on narrow screens | A bottom bar with five places is what consumer apps use and keeps every place one tap away |
| Fill the width with card grids, several cards per row | The current Budgets cards show the cost: nine cards say less than nine rows. Money lists read best as rows |
| Never delete; void with a required reason | Right for audited work records. At home, deleting a mistyped entry should be one confirm. Archiving categories and hiding accounts already cover what must be kept |
| Count tiles as the home page | That is today's Dashboard |
| Dense table rows with many short columns | Fine at a desk; the nine-column Recurring table is unreadable on a phone |
| The house colours, header and stripes | The app's own look is good and stays |

---

## 9. The path

**Update, 2026-12-28: one release.** The owner chose to ship the redesign as one release and to fix nothing in the current app first (decision 1). That changes this section as follows.

- **Not built:** Part A's interim versions. The eight-option menu (step 4), the nine-block Dashboard (step 2) and the seven-entry rail (step 3) were stepping stones on the current screens. The release goes straight to the panel, the six-block Home and the five places.
- **Carried into the release:** everything Part A takes away (the rule-check card, the month-close stack, the per-page help panels, the always-on backup line, the repeated Dashboard blocks), the seven defects, and the word list in 7.9.
- **The order below is now build order, not release order.** Sizes and risks still apply. "Each step ships alone" no longer does.
- **Added by section 13:** the "Next time" setting, the "Filed" line with Undo, "Recent changes", and showing a never-seen name once. They belong to steps 6 and 7.

No time estimates. Sizes: small, medium, large by how much of the app each touches.

### Must-have in the release

The seven defects in section 6 were to be fixed early. With one release they must not be left to fall out of the redesign by accident. Each is a requirement with its own check.

| # | Defect (section 6) | What the release must do |
|---|---|---|
| 1 | A self-only member can write a household rule | No rule of any kind can be written from a self-only account. Refused on the server for every action, not only hidden on screen. Their rows offer category and note, nothing else (decision 10) |
| 2 | A self-only member is offered an option that always fails | Nothing is shown that the server will refuse for that person |
| 3 | Two Dashboard cards disagree about budgets | One budget total, used by Home and by Budget. A parent shows the sum of its children |
| 4 | One picker, two behaviours | One "Next time" setting, always visible, the same on every screen (section 13). Help describes that and nothing else |
| 5 | Month-close stack with no limit | Months close automatically. Past months are marked closed once at upgrade and nothing is sent (decision 8) |
| 6 | Copy names a page that is not on screen | Every "where to find it" line names a place in the new navigation |
| 7 | Delete is not last | Delete is last, red and divided, in every menu |

Also must-have, from section 13: no row is filed out of sight from a name the household has never seen; nothing leaves the Review list without a "Filed" line and Undo; the person can be set after the category.

### Part A: remove or hide (first written as cheap steps on the current app)

| # | Step | Size | Risk | After the one-release decision |
|---|---|---|---|---|
| 1 | **Stop asking.** Remove the "Rules categorized these on import" card. Show only the latest open month, below the drop zone, until step 13 makes it automatic. Show the backup line only when something is wrong. Remove the eleven "What is this page for?" panels (Help keeps the text) | small | Low. A filter "filed by rule" stays for anyone who wants to look | Carried in. The new screens are built without these |
| 2 | **Cut the Dashboard to nine blocks.** Remove Saved this month, Recorded billing, Coming due (fold into Coming up), both charts and Top merchants (already on Reports). Combine Net worth and Cash runway into one line | small | Low. Nothing is lost, only moved | Not built. Home (step 8) replaces the Dashboard |
| 3 | **Shorten the rail to seven.** Review becomes a tab on Transactions with the count on Transactions. Import becomes a button there and on the Dashboard. Recurring becomes a tab on Insights. Help moves to the account menu. The kid gets Dashboard, Transactions, Goals | small | Habit. Two tests pin the current rail and must change with it (`nav.ts:147-153`). Old addresses keep working | Not built. The release goes straight to five places. The two tests still have to change |
| 4 | **Regroup the transaction menu to eight** (4.5), with dividers and Delete last in red. Merge the four link options into one dialog and the three rule options into one, reusing the Budgets dialog | small | Low. The server actions do not change | Not built. The panel (step 6) replaces the menu |
| 5 | **Fix the seven defects** in section 6, and the word list in 7.9 for the labels that exist today | small | Low. Defect 1 should not wait for anything else | Carried in as must-haves, above. The word list applies to every new label |

### Part B: restructure

| # | Step | Size | Risk and how to hold it |
|---|---|---|---|
| 6 | **The transaction panel.** List left, row right; a sheet on a phone. Category with the "Next time" setting, person, kind, "part of", note, all saved at once with Undo. Split and Delete under More | medium | The largest file in the app. Keep the server actions; the panel calls them. Build it first: steps 7 and 10 open rows in it |
| 7 | **Review by merchant** as the default, with "Next time", the "Filed" line, Undo and "Recent changes" (section 13) | medium | Needs the changes underneath listed in 13.7. The single-row view stays one click away |
| 8 | **New Home.** Replaces the Dashboard | medium | The "left to spend" figure is new. Show its four parts, and check it against the old tiles on the test household before release, since the two never run side by side |
| 9 | **Bills & loans.** Three tabs, three add forms, detected charges in the same list, the loan page with one figure and a folded ledger. Remove Insights, Recurring and Item types | large | The biggest behaviour change is counting steady charges without asking. Build the merged page first with today's rules, then switch that on, so the two can be tested apart |
| 10 | **Budget as rows, Goals as a tab.** One "Edit budget". Personal budgets behind a setting | medium | Parents now show the sum of their children; say so in the release note |
| 11 | **Reports to five cards** | medium | Low. Check that every removed number is reachable from one of the five |
| 12 | **Settings in three groups, Advanced folded.** Move the theme switch. Cut Help to the monthly routine and a word list | medium | Low |
| 13 | **Import as one screen; month close automatic; first run with a third step** | small | See migration below |

Then delete the old pages and their redirects' targets.

### Old and new side by side

Decided 2026-12-28: they do not. One release replaces the old screens. (As first written, the old menu ran beside the new panel, and the old Dashboard beside the new Home, for one release each.)

- No release has an old screen beside its replacement.
- Every old address redirects to its new place for good: `/review` already does.
- A household that upgrades mid-month loses nothing. Its transactions, categories, rules, budgets, goals, loans and items are read as they are. The only changes to stored data are the ones listed below.
- With no overlap, whatever would have been compared side by side has to be compared before release, on the test household.

### Data migration

- **Steps 1 to 6, 8 and 10 to 12: none.**
- **Step 7 (section 13):** a new, empty record of changes (who changed which row, from what, to what). If decision 16 is yes: at upgrade, a store whose purchases a person has filed under two or more categories switches to "Ask me". Rows already filed are not touched, and Home lists the switched stores once.
- **Step 9:** the kind is already stored on each item type, so items keep working. The household's own type names can be kept as a label or dropped. Recurring marks stay stored as they are.
- **Step 13:** mark every past month as closed once, at upgrade, without sending anything. Otherwise an old install could send a run of summaries.
- **One new setting:** "personal budgets", on by default only where a personal limit already exists.

---

## 10. What is good and must not be lost

- **Nothing leaves the house.** No outside calls unless the admin turns one on. Receipts are read on the server. The app says so where it matters.
- **Import is safe.** A preview before anything is written, duplicates skipped, a whole import undone later.
- **The category picker on the row saves at once.** One pick, no dialog.
- **Review "By merchant" with "File all N".** The best screen in the app. It becomes the default.
- **The Budgets "Change category…" dialog.** Three plain choices about the future. It becomes the model for the panel.
- **Every figure links to the rows behind it.** Dashboard, Budgets and Reports all do this.
- **Suggestions come from the household's own past** and are never applied without a press.
- **The month forecast** says what it is made of in plain parts.
- **Loan honesty.** Estimates are called estimates; a balance check records how far off the estimate was.
- **The self-only view is enforced on the server**, not only in the menus (with the one hole in section 6).
- **Phone and desktop have the same controls.**
- **One look.** Type, colour and money formatting are consistent in light and dark.
- **Undo after bulk actions.**
- **Cards that hide when they have nothing to say.** The right instinct; the target applies it harder.
- **Plain wording where it was tried:** "Borrowed, we owe them"; the six ways a rate is charged.

---

## 11. Decisions only the owner can make

| # | Decision | Recommendation | Decided 2026-12-28 |
|---|---|---|---|
| 1 | Redesign the front in steps, or only trim | Redesign in steps. Part A first either way | Redesign, released all at once. Overrides the step-by-step releases in section 9; its order is now build order |
| 2 | The one number on Home: "left to spend" or "spent" | Left to spend, with its four parts beside it | Left to spend, with its four parts beside it |
| 3 | Is the warranty and receipt drawer part of this app | Keep it as the third tab of Bills & loans. Off Home except an expiry line | Keep, as the third tab of Bills & loans |
| 4 | How deep loans go | Keep the interest engine. Show one figure and payments; fold the ledger | One owed figure and payments; interest details folded |
| 5 | Stop asking for a check on rule-filed imports | Stop | Stop asking |
| 6 | Count steady detected charges as recurring without asking | Yes, for amounts that barely move. Ask once for the rest | Count steady amounts automatically; ask once for the rest |
| 7 | Should guesses file themselves | No. Keep them as suggestions, cleared with one "Accept all" | Stay suggestions, with one "Accept all" |
| 8 | Month close | Automatic. Remove the button | Automatic; old months closed once, nothing sent |
| 9 | Personal budgets | Hidden until a household turns them on | Hidden until turned on; on where a personal limit exists |
| 10 | What a kid may do | See their own; set category and note on their own rows. No rules, no transfers, no items | Category and note on their own rows, nothing else |
| 11 | Local AI, sharing packs, preset pack, audit log, updater, bank sync | Keep all, under Settings, Advanced | Keep all, under Settings, Advanced |
| 12 | The names "To sort" and "Bills & loans" | Use them, or choose others; then use one name everywhere | "Review" and "Bills & loans". Read "To sort" as "Review" everywhere in this report |
| 13 | Help | One page: the monthly routine and the word list | One short page; per-page help panels removed |

Three more decisions came out of the follow-up and are not yet decided: 14, 15 and 16, in section 13.8.

---

## 12. What was not checked

- Several files in one import, OFX files, the "Add a bank" wizard past its first screen.
- Bank sync, email and Telegram sending, the weekly and monthly summaries, local AI suggestions.
- Uploading and reading a receipt; restoring a backup; the updater.
- An adult member who is not an admin. Login, change password and two-step screens. Dark mode. Tablet widths.
- "Who owes us", possible duplicates, and transfer-pair prompts: the test data has none.
- A loan with payments linked. The test loans have none, so the ledger shows interest only.
- Menu variants marked "read" in section 4.1.
- No tests were run. No existing file was changed.

Screenshots named `desk-*`, `phone-*` and `desk-riley-*` are the supplied set. Other names (`menu-tx-2.png`, `tx-bulk.png` and so on) were taken during this review and sit in the review scratchpad's `x` folder, which is temporary. While testing, two categories were changed and two rules (a Transfer rule for SNACK SHACK and a category rule for SQ *RIVERSIDE MARKET) were created in the throwaway data.

---

## 13. Follow-up: mixed merchants, undo and the person trap

Added 2026-12-28, after the owner raised three problems in sorting. All three are real and all three were reproduced. They share one cause with defect 4: in Review a single tap does three things at once. It files the row, writes a household rule, and takes the row off the screen. It says none of them.

Everything in this section is for the redesigned app. Nothing is proposed for the current screens.

### 13.1 What was tested

Run on a second empty install with two made-up statement files, and on the main test household.

| Test | Result |
|---|---|
| Imported three Amazon purchases under three bank spellings | The app stored three different merchants: `AMZN MKTP CA`, `AMAZON.CA` and `AMAZON.CA*AB1CD2EF3`. An order code is dropped only when it holds five or more digits (`src/lib/categorize/normalize.ts:98-99`) |
| Picked Shopping for one of them in Review | The row left the list about 120 ms later. No message, no Undo. The rule "AMAZON.CA, exact, Shopping" was written |
| Installed the preset pack, then imported eight more rows | "8 added … 2 need review. 6 transactions were categorized by rules." Filed without appearing in Review: two Amazon purchases (by the rules my single picks wrote), one hardware store (same), and three names never seen before, caught by pack rules. One was wrong: SUBWAYS TRANSIT PASS, $156.00, filed under Restaurants by the pack's SUBWAY rule |
| Opened "Always ask for rows like this…" on an Amazon row | The dialog offered the text `AMAZON.CA*QW2ER3TY4`, order code included: "Matches 1 transaction." Typing AMAZON by hand gave "Matches 4 transactions" and still missed the AMZN spelling |
| Review card: category first | The row and its person picker were gone. Person first: the row stayed |
| Accept (the tick) | The row left. The whole message: "Accepted." |
| "File all 13" on a merchant group | A message and an Undo button, in a bar under the filters at the top of the list. Scrolled down to the group, the button sat 283 pixels above the top of the screen. Undo itself worked: "13 transactions are back as they were; 1 rule restored." |
| Phone, 390 wide | The same card in the same order: category picker above the person picker |

Read in the code and not run: a Review pick overwrites the store's existing rule with the newest category (`src/lib/categorize/engine.ts:1417-1429`); a transfer rule, or a payment rule on a loan or bill, also keeps a row out of Review (`engine.ts:2135-2140`).

The owner's own data was not opened, so which cause bites hardest in their household is not known. The design below covers all of them.

### 13.2 Problem 1: stores where no single category is right

**Cause.** Four things combine.

1. **A Review pick writes a rule** (defect 4). One Amazon purchase sorted as Shopping becomes "Amazon is Shopping from now on". The next pick overwrites it, so the store's memory is whatever was chosen last.
2. **A rule-filed row never shows in Review, by design.** Review lists rows with no category or with a guess (`engine.ts:2135-2140`). A rule match counts as settled (`engine.ts:165-172`).
3. **Broad rules catch names nobody has seen.** A rule that matches part of a name comes from the preset pack (282 category rules, 275 of them broad), from an imported rules pack, or from Settings. The app's own buttons write exact rules only.
4. **"Always ask" is hard to reach and aims at the wrong thing.** It is option 11 of 13 in the row menu. It matches the bank's text, not the store. So its starting text carries the order code (`src/components/transactions/AlwaysAskDialog.tsx:45`, `normalize.ts:166`), and one store needs one rule per spelling. Yet the app already knows the spellings are one store: the pack renames both to "Amazon" (`packs/canadian-merchants.json:2450`, `:2458`).

The result looks random. An Amazon purchase reaches Review when its order code happens to have fewer than five digits. Otherwise it is filed out of sight under the last category picked.

**Recommended behaviour.** One rule the owner can keep in mind:

> The app files a row out of sight only when a person has already settled that store. Everything else is shown once in Review.

It has four parts.

1. **A store is one thing.** What the app remembers belongs to the name it shows ("Amazon") and covers every bank spelling of it.
2. **Every store has one visible setting, "Next time".** It has two answers: "File as Groceries" or "Ask me". It sits beside the category wherever a row is sorted: the Review row, the merchant group, the transaction panel. Changing it is one tap. There is no dialog and no text to edit.
3. **A store set to "Ask me" always waits in Review.** No guess is filled in. The two categories used most for that store show as one-tap buttons. These rows are never part of "Accept all".
4. **A name never seen before is shown once, even when a rule matched it.** The rule's category is filled in, the row is marked "New", and one press files it. After that the store is settled and stays out of sight.

**How this fits decision 5.** Decision 5 stands. There is no "Check / Dismiss" card, no queue per import, and nothing is asked about a store already settled. On the test household that takes away all 420 rows of that queue. One part needs to change, and it is the owner's call (decision 14): "the row says who filed it" is not enough for a name seen for the first time, because nobody knows to look. A broad rule meeting a new name is a guess, and decision 7 already says guesses are shown. In the test import above, the old card asked for a check of six rows. This rule shows three, the three new names. The hardware store stays out of sight, and Amazon is asked about on purpose.

**How the app learns that a store is mixed.** Three ways. None needs hunting.

| Way | What happens |
|---|---|
| It starts that way | Stores known for selling many kinds of things start on "Ask me". The preset pack already has the list: 17 stores it gives a tidy name and no category (`packs/canadian-merchants.json:2412-2580`). They are Amazon, Walmart, Costco, Real Canadian Superstore, Giant Tiger, Canadian Tire, Home Depot, Home Hardware, Lowe's, Rona, Canac, Patrick Morin, Shoppers Drug Mart, London Drugs, Rexall, Pharmaprix and Jean Coutu. Add payments to people: e-transfers and PayPal. A household that buys only food at Costco switches it to "File as Groceries" once |
| The app notices | The second time a person moves a purchase from a "File as" store to another category, the store switches to "Ask me". The row says so and offers one tap back. A single correction is treated as a one-off |
| The owner says so | "Next time: Ask me", on the row |

**What the owner sees for a first-time merchant that a rule filed.** A row in Review marked "New", with the category already chosen and one line saying where it came from: "Restaurants comes from the preset rule for SUBWAY." Press "Accept" if it is right, or pick another category. Either way that store never comes back as new. These rows are not swept up by "Accept all". After an import the result line counts them: "9 to review: 3 new merchants, 4 from stores that ask, 2 suggestions. 38 filed as before · See them". "See them" opens the All tab on that import. It is a list to read, not a queue to clear.

**Labels.** The setting: "Next time". Its answers: "File as *Category*" and "Ask me". Tags on a Review group: "New", "asks every time", "Suggested". When the app switches a store by itself: "Second Amazon purchase you moved. It will ask from now on." with the button "Keep filing as Shopping".

**Phone.** The same controls, stacked: category, the usual-category buttons, person, Next time. No menu and no dialog (13.5).

### 13.3 Problem 2: no way back from a slip

**Cause.** Review is a live filter. Saving a category takes the row out of the filter and the page redraws without it (`src/app/(app)/transactions/actions.ts:343-348`). A single pick or Accept records no undo. Undo exists for bulk changes only: one record per person, the last change, for 15 minutes (`src/lib/bulk-undo.ts:22-40`; `actions.ts:215` is called from bulk actions and not from the single-row ones at `:292` and `:363`). Its button sits at the top of the list, away from where the tap happened (`src/app/(app)/transactions/transactions-client.tsx:3893`). A category change is not written to the audit log, and the list cannot be put in order of "changed last" (`transactions-client.tsx:383-388`). After a slip there is nothing on screen and nothing to search by.

**Recommended behaviour.**

1. **A filed row does not leave.** It folds to one grey line in the same place, showing what it was filed as, the person, the "Next time" setting and "Undo". It stays until the owner leaves Review or presses "Clear". The count on the tab drops at once.
2. **Undo puts back everything the tap did**: the category, the person, what the app remembers for the store, and every row filed with it. It works on each change for 15 minutes, not only on the last one. After 15 minutes the line offers "Edit" in its place. The 15 minutes is the app's own limit today: later, an import may have touched the same rows.
3. **"Recent changes" answers "what did I just change" later.** It is the All tab showing the rows the signed-in person changed, newest change first. Each line says what changed ("General to Groceries · now asks") and offers Undo or Edit. Kept for 30 days. Reached from "See changes" in Review and from Filter.
4. **No "are you sure" dialogs.** A result that stays visible, with Undo beside it, beats a question before every tap.

**Labels.** "Filed", "Undo", "Edit", "3 filed just now", "See changes", "Clear", "Recent changes".

**Phone.** The same folded line, two lines tall. The newest change also shows in a bar just above the bottom tabs, "Filed as Transit · Undo", within thumb reach, until the next change.

### 13.4 Problem 3: category before person

**Cause.** A Review card has its controls in this order: category, person, confirm (`transactions-client.tsx:2472`, `:2483-2494`, `:2502-2512`, `:2521`). Each saves on its own. Saving the category removes the row. Saving the person does not. The merchant group has the same trap as two separate forms: "File all N" first, "Set person for all N" under it (`src/components/review/MerchantGroups.tsx:160-170`, `:196-208`).

**Recommended behaviour.** The folded line from 13.3 keeps Person and "Next time" working after the row is filed, so the order stops mattering. In a merchant group, category, person and "Next time" sit on one line with one button, and "File all 14" applies all three.

**Labels.** "Person", with "Shared" for nobody in particular (7.9).

**Phone.** Person is a picker on the open row and stays on the folded line.

### 13.5 The Review tab with all three fixes

Desktop:

```
 Transactions                                      [ Search...      ] [Filter] [+ Add v]
 ( Review 19 )  ( All )       1 filed just now · See changes · Clear   [Accept all 16 suggestions]

 SUBWAYS TRANSIT PASS · Dec 9 · -$156.00                                                 New
   [ Restaurants v ]   Person [ Shared v ]   Next time [ File as Restaurants v ]     [Accept]
   Restaurants comes from the preset rule for SUBWAY.

 AMAZON · 2 purchases · asks every time
   Dec 6  -$205.00   [ Choose... v ]  [Shopping] [Groceries]         Person [ Alex v ]
   Dec 2   -$64.25   [ Choose... v ]  [Shopping] [Groceries]         Person [ Alex v ]
   Next time [ Ask me v ]

 Filed  NORTHSIDE HARDWARE · Dec 8 · -$9.75 · Maintenance
        Person [ Shared v ]   Next time [ File as Maintenance v ]                     [Undo]

 BIGBOX STORE · 14 purchases · $1,749.49                                           Suggested
   Dec 15 -145.69   Nov 15 -157.40   Oct 15 -118.61   show all 14
   [ General v ]   Person [ Shared v ]   Next time [ File as General v ]        [File all 14]

 CORNER BISTRO · 2 purchases · $96.16                                              Suggested
   [ Restaurants v ]   Person [ Sam v ]   Next time [ File as Restaurants v ]     [File both]
```

Phone, before and just after the owner changes the first row to Transit:

```
+------------------------------+     +------------------------------+
| Transactions     [+] [Filter]|     | Transactions     [+] [Filter]|
| (Review 19) (All)            |     | (Review 18) (All)            |
| 1 filed just now       Clear |     | 2 filed just now       Clear |
|                              |     |                              |
| SUBWAYS TRANSIT PASS     New |     | Filed  SUBWAYS TRANSIT PASS  |
| Dec 9              -$156.00  |     | Transit · Shared        Undo |
| [ Restaurants            v ] |     | Person    [ Shared v ]       |
| Person    [ Shared v ]       |     | Next time                    |
| Next time                    |     | [ File as Transit        v ] |
| [ File as Restaurants    v ] |     |                              |
| [          Accept          ] |     | AMAZON     asks every time   |
|                              |     | Dec 6              -$205.00  |
| AMAZON     asks every time   |     | [Shopping]  [Groceries]      |
| Dec 6              -$205.00  |     | [ Other category...      v ] |
| [Shopping]  [Groceries]      |     | Person    [ Alex v ]         |
| [ Other category...      v ] |     |                              |
| Person    [ Alex v ]         |     | Filed  NORTHSIDE HARDWARE    |
|                              |     | Maintenance · Shared    Undo |
| Filed  NORTHSIDE HARDWARE    |     |                              |
| Maintenance · Shared    Undo |     |                              |
+------------------------------+     +------------------------------+
|                              |     | Filed as Transit        Undo |
+------------------------------+     +------------------------------+
| Home Trans Budget Bills More |     | Home Trans Budget Bills More |
+------------------------------+     +------------------------------+
```

How to read them:

- **A pick or a press files.** A row with a category already filled in has a button ("Accept", "File all 14"). A row with none is filed by the pick itself. Nothing else files anything.
- **A filed row folds where it stood.** Person and "Next time" on it still work. On a phone the newest folded line stays open, as on the right; tap an older one to open it.
- **"Accept all" covers the "Suggested" groups only.** New merchants and stores that ask are never swept in.
- **A store that asks shows each purchase on its own**, because each can differ. There is no "File all" for it.

### 13.6 What this changes in the earlier design

| Where | Was | Now |
|---|---|---|
| Transaction panel (7.4) | A Save button, while the picker on the row saved at once | Everything saves at once, on the row and in the panel. The panel says "Saved" and offers "Undo". No Save, no Cancel |
| "Remember" (7.4, 4.5) | Three choices in the panel, a tick in Review | One setting, "Next time", with two answers, the same everywhere |
| "Always ask" (4.5) | Third choice in the panel only | "Next time: Ask me", on the Review row too, for the whole store |
| Review tab (7.4) | A filed group left the list | It folds in place with Undo. Wireframes replaced by 13.5 |
| Rule-filed rows (7.7, decision 5) | Never shown | Never shown for a settled store. Shown once for a new name (decision 14) |
| Bulk bar (4.5) | Category, "Remember" tick, Apply | Category, "Next time", Person, Apply |
| After an import (7.4) | "47 added. 9 need sorting." | Says how many are new, how many are from stores that ask, and how many were filed as before |
| Settings, "Remembered rules" | One list of rules | Stores that ask are listed first, as their own group |
| Word list (7.9) | | "Next time", "Ask me", "Filed" added |

Sections 4.5, 7.2, 7.4, 7.7, 7.9 and 9 were corrected in place.

### 13.7 What this changes underneath

These are engine changes. The first report said the engine stays as it is; these are the exceptions, alongside the five in 7.1. All are inferred from the code, not built or tried.

| # | Change | Size |
|---|---|---|
| 1 | **One store, one memory.** What is remembered attaches to the shown name and is applied to every bank spelling that maps to it. When names are compared, an order code after `*` is ignored whatever its digit count | medium |
| 2 | **"Seen before" at import.** A rule match on a name no person has settled is stored as a suggestion, not a filing. The Review index has to be rebuilt to include it (`drizzle/0030_review_index_and_deactivation.sql`): one migration | medium |
| 3 | **"Next time" replaces four things**: the silent rule from a Review pick, the "Remember" ticks, "Apply to all matching" and the "Always ask" dialog. Underneath are the rule kinds that exist today. A pick stops overwriting what a store remembers (`engine.ts:1417-1429`) | small |
| 4 | **Undo for single changes.** The undo record already holds what is needed: rows, rules and training (`bulk-undo.ts:32-35`). It keeps one per person; it becomes a short list. An older Undo is refused when a newer change touched the same row or store | medium |
| 5 | **A record of changes** for "Recent changes": who, when, from what, to what. New, and empty at upgrade | small |
| 6 | **The starter list of mixed stores**, taken from the pack's name-only entries | small |

### 13.8 New decisions for the owner

| # | Decision | Recommendation | Decided 2026-12-28 |
|---|---|---|---|
| 14 | Show a never-seen name once in Review even when a rule matched it. This changes one part of decision 5 and nothing else in it | Yes. Without it, a first-time merchant caught by a broad rule is still filed out of sight, and the only way to find it is "See them" after each import | Yes, show once |
| 15 | Start well-known mixed stores on "Ask me" (the 17 in 13.2, plus payments to people) | Yes. A household that wants one category for such a store sets it once | Yes, all 17 plus e-transfers and PayPal |
| 16 | Let the app switch a store to "Ask me" by itself after the second correction, and at upgrade for stores a person has already filed under two or more categories | Yes. It tells the owner when it does, and one tap puts it back. The other choice is that it only suggests the switch | Yes, switch and say so; same at upgrade |

### 13.9 What was not checked here

- Which rule kinds file first-time merchants in the owner's own household.
- Bank sync: it runs the same engine at `src/lib/simplefin/sync.ts:313`, read and not run.
- Undo of a single change, "Recent changes" and the folded line do not exist yet, so nothing about them could be tried.
- No tests were run. No existing file was changed.

The second install was stopped after the tests. On the main test household, one more pick was made in Review (PAYFLOW *HOBBYHUT) and one guess was accepted (BIGBOX STORE); each wrote a rule. One person was set. A "File all 13" was run and then undone.

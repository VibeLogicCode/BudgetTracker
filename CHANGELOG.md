<!--
  HOW TO KEEP THIS FILE

  Every update session does two things, together, in the same change:
    1. bump "version" in package.json (that field is the single source of truth), and
    2. move the Unreleased notes below into a new dated section for that version.

  install/update.sh and install/update.ps1 both print package.json's version before and
  after an update, Settings -> About shows it next to this file's contents, and
  /api/health reports it — so a bump with no entry here is immediately visible as a gap.

  Format follows Keep a Changelog (https://keepachangelog.com/en/1.1.0/) and the version
  numbers follow Semantic Versioning. Keep the group headings to the standard set:
  Added, Changed, Deprecated, Removed, Fixed, Security. Leave the Unreleased section in
  place (empty is fine) so the next session has somewhere to write.
-->

# Changelog

All notable changes to Budget Tracker are recorded here.

## Unreleased

## [2.3.0] - 2026-12-31

Loans, done again from the figures up. Every page now reads one history, so what is owed is the same
everywhere, to the cent. Migration 0037 runs by itself at the first start: balances and payments
stay as they were, and some loan names on transactions read better. What is owed today can differ
from 2.2.0, because interest is worked out again. Older versions will not open the database after
it, so keep the backup the app makes before it updates if you may want to go back.

### Added

- A new page for each loan. It opens with what is owed today, interest so far included, and what
  that is made of. Under it is one history, by entry, by month or by day.
- Record a payment on the loan itself. One typed there can be changed or deleted, with Undo.
- Check the balance takes the figure from a statement as one line in the history, says how far off
  the app was, and hides nothing before it. A payment on the same day can count before or after it.
- A loan with a regular payment says when payments to the lender are not counted yet, with one
  button that counts them and an Undo.
- When money comes in and you pick a loan for it, the app asks whether all of it or only part is for
  the loan. Nothing is saved until you answer.
- A transaction that is on a loan can move to another one.

### Changed

- "When interest is added" is a list in words, such as "The 1st of each month", with the next date
  under it. It used to be a box for a number.
- Editing a loan never changes its balance. Check the balance is the one place for that.
- Adding a loan asks for less at first, and what it asks depends on the kind of loan.
- The first rate on a loan that had none asks from which day interest counts. Clearing a rate, or typing
  0, asks from which day the loan is free, and the interest from before stays.
- A loan to somebody has its own words, and nobody is asked to check its balance against a bank.
- Correction lines are gone. A rate dated in the past changes the months it covers.
- A transaction is on one loan at a time. Two loans share one through Split….
- The audit log and the sent messages in Settings are lists like the rest of the app, in plain words
  and in the household's own time zone.

### Fixed

- Paying exactly what the page says is owed pays the loan off.
- A payment on the day of a typed balance is no longer lost without a word.
- Interest is right after payments are linked, unlinked, moved or found by name, not only the next
  day.
- A rate on the original amount stops charging once the money is paid back.
- "Done by" counts from what is owed now and the payment you typed.
- Reports, Home and the list of loans show the same total. A loan counts there from the day it started,
  not from the day it was typed in, and adding one asks for that day.
- Part of a payment could be shown as interest for days that came after it.
- Money lent out is no longer described as money off the loan.
- A loan with no interest shows when it will be paid off, as one without a rate does.
- Deleting a loan gives its transactions the bank's name back, and can delete the payments that were
  typed in on it.

## [2.2.0] - 2026-12-30

Loan interest counts from the day the money goes out, and every day of it can be seen. Nothing to
migrate. If a loan's rate changed or began partway through a month that has already closed, the days
are now charged at the right rate and the difference is added as one Correction in its entries.

### Added

- A loan shows its unposted interest: what has built up this month and is not on the balance yet, with
  the day it will be added.
- Show every entry on a loan has By day: what each day cost, what is unposted by then and the balance,
  for the last year.
- A loan whose first rate was dated after the money went out says so, with one button that counts the
  interest from the start and an Undo.

### Changed

- "Interest this month" on a loan is now what will be added on the next posting day, worked out from
  the days gone and the days left.

### Fixed

- A loan's rate counts from the day it starts. One that started partway through a month was ignored
  until the next month, so a loan made from a purchase could show $0.00 interest for its first month.
- The first rate given to a loan counts from the day the money went out, not the day it was typed in,
  and Edit no longer asks for a day. It still asks when a rate changes.
- A correction on a loan is settled once. The months after it could get small corrections of their own,
  up and then down again.
- A loan marked interest-free stays marked when it is edited, and can turn interest-free from a day.
  A rate added to one later leaves the free days free.
- The interest part of a payment this month is what the month will really cost, not a month at today's
  balance.
- A new rate dated before the one there is now is refused, instead of stopping when that one starts.

## [2.1.0] - 2026-12-29

Pay and the repayment of a loan can arrive as one deposit. Migration 0036 runs by itself at the first
start and changes no figure.

### Added

- Part of a transaction can be on a loan. When pay arrives with the repayment of a loan in it, open
  the deposit, pick the loan, press Only part… and type how much. That much comes off the loan and is
  not income, and the rest is filed like any other purchase. In Split…, each part can go to a loan or
  a category.
- Search under Transactions also finds purchases by category or group: Food finds Groceries too.
- "Check the balance" on Home shows the balance and has Still right for when nothing changed. It asks
  again in three months. Nothing about the loan moves, and Update is still there for a new balance.
- Home says how far under or over budget the month is, beside what is spent and left. It is the figure
  at the top of Budget.

### Changed

- A loan the household owes names a payment "Payment to" it and borrowed money "Loan from" it. The two
  had the words of a loan that is owed to the household.

## [2.0.2] - 2026-12-29

Security updates. No migration, and nothing looks different.

### Security

- The packages that write and read backups (tar 8), read bank files (papaparse 5.7), and compare
  versions (semver) are at versions without known security problems. So are the tools the app is
  built and tested with.
- Backups made by earlier versions restore as before.
- A second check that an uploaded bank file stays in its own folder.

### Changed

- A backup that cannot read one of its files fails and says so, and the earlier backup stays.

## [2.0.1] - 2026-12-29

Split, loans and bills are easy to find in Review again. No migration.

### Added

- Every purchase in Review has an Edit button. It opens the purchase, with split, bill, loan and
  everything else in one place.
- "Is it a bill?" on a purchase. Yes puts the store under Bills from its first charge, No keeps it
  out. The answer covers every way the bank spells that store.

### Changed

- Split sits beside Category instead of under More.
- A purchase that is already part of a loan offers your other loans under "Also part of". When it
  also has parts, a line says that the loan counts the whole amount.

### Fixed

- A purchase you split, linked to a loan, marked as a transfer or filed from its panel stays on the
  Review page as filed, with Undo. It used to disappear.
- A person you pick in the Review list is kept when you answer that purchase in its panel.
- Starting a loan from a purchase can be undone. The loan stays, and the purchase comes back.
- A split, a transfer or a loan payment can still be undone after a later answer about its store.

## [2.0.0] - 2026-12-28

Migration 0035. A redesign of every screen. All your data, rules, budgets, loans and settings carry
over, and old bookmarks open the matching new page. Take a backup before updating: going back to
1.64 means restoring it.

The first start after updating does four things once: stores whose purchases you filed under two or
more categories are set to ask you each time, past months are closed without sending anything,
personal budgets are switched on if anyone already has one, and savings targets from
more than a month ago stop at the month they were set for.

### Added

- Home shows one number, what is left to spend this month, and how it is made up: spent, bills still
  due, savings and what is left. Under it, a short list of what needs you.
- Every store has one setting, Next time: file it for me, or ask me. It can be changed in Review and
  on any purchase.
- Stores that sell a bit of everything (large online shops, warehouse and dollar stores, PayPal and
  e-transfers) ask for a category each time, listed one purchase at a time.
- After you correct the same store twice, the app starts asking about it and says so on Home.
- Undo for 15 minutes on changes to purchases, whether one or hundreds, and on every answer in
  Review.
- Review accepts every ticked store with one button. A filed purchase stays on the page until you
  leave, and "See changes" lists what was filed in the last 30 days.
- A purchase opens in a panel beside the list, where every change saves at once.
- Bank files with ordinary column headings are read without a setup step. For the rest, you point at
  the columns in a picture of the file.

### Changed

- Five places instead of fourteen: Home, Transactions, Budget, Bills & loans and Reports, with
  Settings and Help below them. Recurring, Insights, Goals, Warranties, Review, Import and Merchant
  rules are now parts of those.
- A steady monthly charge counts as a bill without being marked. One that comes back with a different
  amount asks once.
- A group's budget is the sum of the categories in it. A limit you had set on the group itself, above
  that sum, is kept as its own line.
- Months close by themselves, seven days after they end at the latest.
- A savings target carries on until you change it. Reports can show it for months that had none
  before.
- A loan shows one figure, owing today. The interest detail is folded under it.
- Preset rules no longer file the mixed stores above. A rule you wrote yourself still does.
- A member who sees only their own transactions has a page of their own, and can change the category
  and the note on their own purchases only. The server refuses anything else.
- Settings has three groups. Bank sync, local AI, file formats, sharing, updates and the audit log
  are under Advanced.
- Help is one page.
- New colour, and the same look in light and dark.

### Removed

- The Recurring, Insights and Review by merchant pages, the monthly check-in, and changing many rules
  at once.

### Fixed

- A loan statement chosen in Update balance was read but not saved with it.
- Net worth no longer reads as falling by the whole of a loan in the month its balance was first
  entered.
- Choosing a category before a person no longer makes the purchase leave the list.
- A credit card bill paid from another account no longer counts on top of the purchases on that card.
- Typing in one purchase no longer changes how that store is filed for everyone.
- A store keeps its setting when it is renamed.

## [1.64.1] - 2026-11-14

Migration 0034 adds an index for sign-in records and allows only the admin and member roles. A
second security review of the whole app, with these checks added. People who were asked to change
their password must now do so before anything else works.

### Security

- Sign-in: password checks are limited across the server, and failed sign-ins from browsers the
  app has not seen before share a household-wide budget, so a burst of attempts cannot slow the
  app down for everyone. Browsers you have signed in with before are not affected.
- A forced password change is now required by every page, action and download, not only pages.
- Wrong current passwords and codes when changing a password or two-factor sign-in are counted
  like sign-in attempts. Turning off two-factor sign-in now also needs a current code.
- Behind a reverse proxy the app uses the client address the proxy added last. The install guide
  says to have the proxy set that header.
- The admin password reset tool asks for the new password instead of taking it on the command
  line, makes the person change it at next sign-in, and records the reset in the audit log.
- Amounts, statements, import profiles and files are read with size and length limits, staged
  imports and unsaved receipts have storage limits, and very large images are refused before
  they are decoded.
- Members who see only their own money no longer see loan names, notes or receipts belonging to
  someone else on a charge they share, and search only matches their own notes.
- A typed-in transaction can be deleted only by someone allowed to act for its owner, and not while
  it is linked to a loan you cannot open.
- Restore checks the size and contents of a backup archive before unpacking it, and refuses a
  database with unexpected triggers or views.
- More admin changes are recorded in the audit log, and replies from outside services are size
  capped.
- Local AI: one model request at a time, model names checked, and Tailscale IPv6 addresses
  refused like the IPv4 range.

## [1.64.0] - 2026-11-13

Migration 0033. Local AI is optional and off until an admin sets it up. Nothing changes for an
install that does not use it.

### Added

- Local AI (optional): Settings, Connections can point the app at a model server you run on your
  own home network (an Ollama or llama.cpp server). The app refuses any address outside the home
  network, sends nothing anywhere else, and keeps working exactly as before when the server is off
  or unreachable.
- AI suggestions in Needs review: for merchants no rule or guess covers, the AI suggests a category
  and a clean name. Nothing is filed until you press Use; Remember turns it into a rule as usual.
- Receipt fields: after a receipt is read, the AI can suggest the vendor and other fields. It only
  fills fields nobody has typed in, and figures found on the receipt itself win.
- Ask in words: type a question such as what you spent at the vet last year, and the app opens the
  matching Transactions view. The app does all the arithmetic; the AI only picks the filter.

## [1.63.0] - 2026-11-13

Migration 0032. Existing split parts follow their transaction's person, as before.

### Added

- Year-end pack: on Reports, pick a year and download a detail CSV of every transaction in
  tax-relevant categories, or a zip with that CSV and the linked receipts. A Year in review card
  sums up income, spending, the top categories, tax-relevant totals and the largest purchases.
  Members who see only their own money get the same downloads for their own rows.
- Split a charge between people: each part of a split can belong to a person or the household, so
  a shared bill counts toward each person's spending, budgets and Who spent it.
- Restore by upload: Settings, Backups can restore a backup file uploaded from this computer, for
  moving to a new machine. It goes through the same checks as restoring a listed backup.

### Fixed

- Restoring a backup larger than 2 GB no longer fails.

## [1.62.0] - 2026-11-12

### Added

- Review by merchant: Needs review can group rows by merchant, so one decision (category, person,
  transfer or recurring) files every waiting row of that merchant, with the usual option to
  remember it as a rule.
- Undo for bulk changes: each person can undo their own last bulk change for 15 minutes. If any of
  those rows changed since, Undo refuses rather than overwrite the newer change.
- Transfer pairs: equal and opposite amounts between two household accounts within 3 days are
  suggested as one transfer, confirmed in one tap.
- Make your numbers sharper: Insights lists charges that look recurring, each with Mark recurring
  and Not recurring and a sentence on why marking helps. Recurring has its own menu entry.

### Changed

- The month check-in replaces the straight-line pace. Heading for is what was spent so far, plus
  bills and recurring charges still due this month, plus what was usually spent after today's
  date in recent full months. A large payment early in the month, such as a mortgage, is no
  longer projected again. The Net tile says how much the month is on track to keep, from typical
  income, and the pace alert and digest use the same figure.

## [1.61.0] - 2026-11-12

Migration 0031. Every transaction now records how it arrived (typed in, CSV, QFX/OFX or bank sync);
existing rows are labelled from what the data already shows.

### Added

- Possible duplicates: a row with the same account and amount within 3 days of a row that came in
  another way (for example one you typed in, then the bank brought) is caught. The import preview
  lists them with a Leave out tick; bank sync and batch import hold them in Needs review, where
  Keep both or Delete this one decides. Held rows count in no figure until then.
- Delete one imported row: an admin or the row's owner can delete a single row from a statement or
  bank sync. It is audited, and importing the same file again leaves it out.

### Changed

- Linking an account to bank sync first shows how many rows already cover the period and starts
  the first sync the day after the newest imported row, with a date you can change. An account
  linked to an existing connection now gets its full first window instead of only the last few
  days.

## [1.60.1] - 2026-11-12

### Security

- zod 4.6.7 for an open advisory. Forms and imports accept the same input and show the same messages
  as before; schemas now go through one shared module.

### Fixed

- A few error messages that showed a block of technical detail now show one plain sentence.

## [1.60.0] - 2026-11-12

Migration 0030. Accounts closed before this release get a closing date of the day after their last
activity, so past net worth keeps them until then.

### Fixed

- Transactions: rows filed or marked in a bulk action leave the selection, so the next bulk action
  can no longer re-file them or rewrite their merchant rules.
- Spent counts money out only. Money in that is not categorized yet no longer lowers it; it shows
  as a quiet line under Money in, on Budgets and on Reports. Net is unchanged.
- The vs last month figure compares the same days of last month instead of the whole month.
- Goal pace averages complete months only, so the 1st of a month no longer flips a goal off pace.
- Past net worth keeps an account until the day it was closed.
- An amount like 12,34 reads as 12.34; an amount the app cannot read for certain, such as
  1.234,56, becomes a row to fix instead of a wrong number.
- Bank sync backs off after a failure instead of spending the day's sync allowance.
- OFX and QFX imports no longer ask for an import profile, on the single-file and batch screens.
- Reports, Who spent it, the weekly and monthly digests and the savings chart use the same Spent
  figure as the Dashboard.
- Bank sync skips accounts you have closed.
- Members who cannot import no longer see import buttons on the Dashboard or Reports.

### Changed

- Import history shows more on request, and quiet bank syncs fold into one line.
- Undo import lists the notes, splits and hand-set categories that go with the rows.
- Backups: each new archive is checked before it is kept, a missed nightly backup runs at start,
  and the admin's Dashboard shows the age of the last good backup.
- The review count shows on the phone menu button.
- Dashboard and Reports load with fewer database queries.

### Security

- next 16.4.6, nodemailer 10.5.0 and undici 7.30.2 for open advisories.

## [1.59.1] - 2026-10-27

### Changed

- Settings, Updates: the shared update token warning is now one line inside the Updates card
  instead of a banner. Fix opens a panel with a new token made on your device, each compose line
  to paste under its own service with a Copy button, and the steps for Synology Container Manager
  or docker compose. The line goes away once the app sees the new token.
- Keyboard focus inside a panel or dialog now reaches a folded section's heading.

## [1.59.0] - 2026-10-27

No migration. Rows imported before this release keep the person they were filed to: the card a row
came from was never stored, so nothing is re-attributed.

### Changed

- Import: a card linked to a person now decides who a charge belongs to, ahead of a person rule. The
  order is the linked card holder, then a person rule, then the account's owner; a rule that names
  Household still keeps a row off the owner. Apply now and Create a rule work as before and re-file
  matching past rows.
- Import results, Import all and the preview name the card values that are not linked to anyone,
  and Settings, Accounts shows which import profiles have no cardholder column.
- Budgets: an income line under the header shows money in, spent and net for the month, with
  typical income from the last three complete months and a sentence when the month's limits add up
  to more than that. Household compares household figures; a person compares their own limits with
  the income attributed to them, and when none is, the line points to person rules for a paycheque.
- Budgets: each section's actions share one button style and fold into an Actions menu on a phone.
- Show and hide toggles, back links and card footer actions share one look across the app: accent
  text, an arrow on back links and a chevron that turns when a section opens.

## [1.58.1] - 2026-10-27

Migration 0029. Existing installs keep working and are not asked for a setup token. Synology pull
compose: add WATCHTOWER_TOKEN=<a long random value> to the .env file next to the compose file (see
install/synology-pull.env.example) before pulling the new compose file.

### Security

- Members who see only their own money can no longer link a charge to someone else's bill, withdraw
  a statement on another loan, record a loan payment into an account outside their list, hand an
  item to another person, or rename every matching row in the household.
- A payment rule on such a member's bill or loan now only matches that member's own transactions,
  at import, bank sync and when the rule is saved.
- The price-rise alert and the needs-review count no longer show household-wide figures to those
  members (dashboard, transactions page and their weekly digest).
- Sign-in lockout: a browser that has signed in to an account before keeps its own failure count,
  so someone guessing the password elsewhere no longer locks the owner out. An unrecognised browser
  keeps the same backoff as before.
- Replacing two-factor sign-in that is already on needs the current password and a current code,
  ends your other sessions and sends the account-security notice.
- A restore signs everyone out. Settings, Backups says that users, passwords, two-factor settings
  and deactivations go back to the backup's state.
- New installs: the first-run setup page needs a one-time setup token printed in the server log
  (or the value of SETUP_TOKEN when you set one).
- The pull compose file needs your own WATCHTOWER_TOKEN. Settings shows a notice while the old
  shared value is still in use; updates keep working until you change it.
- Bank sync requests time out, refuse redirects and stop reading an oversized response.
- The release workflow publishes only from main or a version tag, every workflow action is pinned
  to a commit, and the image build checks the OCR language file against its checksum.
- Install docs: back up data/secret.key separately and keep it readable by the owner only; a
  restore onto another install needs the same key for two-factor and saved connection secrets.

## [1.58.0] - 2026-10-21

### Changed

- Budgets: View transactions opens a card's rows in a panel instead of under the card, so the page
  stays where it was. On a phone the panel fills the screen; on a wider screen it sits at the right
  with the page beside it. Its header names the category, the month and what was spent against the
  limit, and the figure updates after each fix.
- Budgets: each row in that panel is one button with an arrow at its end, and tapping it offers
  Change category, Split and More in Transactions. A row a rule or a guess filed carries a small tag
  saying so.
- Budgets: a category with no sub-categories shows its six-month history at the top of that panel;
  View breakdown still opens a parent's history and sub-categories on the card.

### Security

- vitest 4.1.12, for two advisories in its mocking module (a development dependency only; nothing
  in the app or its image changes).

## [1.57.2] - 2026-10-21

### Fixed

- Category dropdowns list only the categories you can use, plus a row's own category if it has
  since been archived; filters still offer archived categories.

## [1.57.1] - 2026-10-21

### Fixed

- Budgets: a dialog opened from a card's row (Always ask, Change category or Split) stays open when
  the fix takes the card off the page, until you close it.
- Budgets: a card opened by the way back from Transactions no longer opens itself again after you
  close it; the card's name is cleared from the address once it has opened.
- Budgets: saving an Always ask rule from a card refreshes the card's rows, so other rows of that
  merchant stop offering Always ask.
- Transactions: after moving to another category's own rows by a link on the page, the filter form
  keeps that list as it is; it used to compare against the category the page first opened with.
- Transactions: a category chip for a different category no longer keeps the previous category's
  "this category only" narrowing; choosing the same category again keeps it.
- Choosing "Also file this merchant this way from now on" over a disabled rule for that merchant now
  enables the rule again with the new category, and says so; it used to change the category and
  leave the rule off.
- Budgets: a row a rule filed, whose rule has changed since, no longer shows the guess hint under
  "Also file"; it says the row was set by a rule that has changed since.
- The category picker in a dialog opened from a list no longer closes as soon as it opens.

## [1.57.0] - 2026-10-21

### Added

- **Fix a row from the Budgets card.** Each row in a card's transaction list has a menu: change its
  category or split it right there, and the card's figure updates. A row a rule filed says which rule,
  and changing its category offers to change this transaction only, to file that merchant the same way
  from now on, or to always ask about it. Open in Transactions lists exactly the rows the card adds up,
  and Transactions shows a way back to the same month and card.
- Budgets: Categorize on Not categorized yet opens the review queue when the queue shows exactly the rows the card counts, so a pick there can also teach a rule.

### Fixed

- Transactions: submitting the filter form after arriving on one category's own rows kept the
  category but widened the list to its sub-categories; it now keeps the list as it was until another
  category is chosen.
- Changing a row's category or split, or sending Always ask rows back to review, now also refreshes Budgets, Dashboard and Reports.

## [1.56.1] - 2026-10-21

### Fixed

- Budgets: Categorize on the Not categorized yet card now lists exactly the transactions the card counts
  for that month, including a loan payment that still has no category, which the review queue left out.
- Settings → Merchant rules: an Always ask rule's menu can send matching rows back to review at any time,
  not only from the dialog when the rule is saved. Only rows a rule or a guess filed go back; rows you
  categorized yourself and split rows stay as they are.
- An Always ask rule's figure on the Rules page reads "Matches N transactions" and agrees with the number
  the dialog shows, even when two Always ask rules overlap.

## [1.56.0] - 2026-10-21

### Added

- **Always ask for rows like this.** A row's menu on Transactions can now tell the app never to file a
  description on its own, for payments like e-transfers where the same text goes to different people for
  different reasons. Matching rows wait in review, choosing a category for one writes no rule, and the
  guesser does not learn from it. The dialog starts from the row's description without the code at the
  end, says how many transactions match, and offers to send rows a rule or a guess already filed back to
  review. These rules are listed under Settings → Merchant rules as Always ask, where an admin can
  turn one off or delete it.
- **Budgets shows spending that has no category yet.** A first card, Not categorized yet, gives the amount
  and the number of transactions, with a Categorize link that opens them in review for the month, and the
  household line at the top adds how much is not categorized yet. Category limits and figures are
  unchanged.

### Fixed

- **Record payment no longer files a bill payment into an archived category.** The payment is left for you to categorize, and the message says why.
- **The Updates card shows a failed check once and clears it after a check that works.** After a failed check it says it could not check, with the time of the last one that worked, instead of up to date.
- **The Add item header names the fields each kind really has**, such as start date and payment amount for a loan, instead of promising a price.
- **Try again is offered only when trying again can help.** A photo with no readable text, a scanned PDF, or a read that kept stopping no longer offers a retry that would fail the same way.
- **The receipt card says reading happens on your Budget Tracker server**, which is true from a phone as well as from the computer it runs on.
- **Import dates follow the household's time zone.** An evening import no longer shows as the next day in the import history, the digest's Last import line, or the reminder that imports have gone quiet.
- **A loan's payoff estimate uses the day its interest posts**, instead of assuming the 1st of each month.
- **Receipt amounts written with a space between the thousands** (such as 1 234,56 $) are read whole instead of losing the first digits.
- **Not recurring is offered for a merchant an item covers.** On the recurring charges page, a merchant listed only because a bill or a loan rule covers it can now be taken off the lists; the item and its bills are unchanged.
- **Removing a receipt while it is being read stops reading it**, so it can no longer fill in the form afterwards. Try again names the file it retries, and screen readers hear the reading and scanner messages.
- **Coming up lists a marked recurring charge whose item has no amount.** A merchant marked recurring and covered by a bill, contract or loan that gives Coming up no row of its own now shows its Expected row.
- **Recurring amounts follow a price rise.** Coming up's Expected amount, the recurring charges page and the Insights summary use the new price once a rise is found, otherwise the median of the last three charges.
- **An item only tracks a merchant whose name contains its words.** An item named Phone no longer claims a shop called PHONEMART; Riverside Water still matches RIVERSIDE WATER UTIL.
- **Mark recurring on a selection skips merchants already marked.** A member no longer gets a refusal because another member had already marked one of the merchants, and the message counts only the merchants that changed.
- **An e-bill PDF keeps its line breaks** where the file marks the end of a line with an empty piece of text.
- **Help describes adding a bill one way**: with its amount due and due date on the add form, and later installments on its page.
- **An update check that cannot reach GitHub says why**, for example that the DNS lookup failed or the connection timed out, and what to check.
- **Help calls the Dashboard's price rises recurring charges**, the word the rest of the app uses.
- **Delete rule and clear works on a rule whose category is archived.** It clears the transactions that rule filed, and another rule on the same merchant is no longer credited with them.
- **A rule on an archived category can be edited.** The form shows its category marked archived, and saves once you pick a live one.
- **The category picker behaves inside dialogs and under the page header.** Escape closes only its list, a right or middle click no longer picks a category, and its list no longer covers the page header.
- **The import summary's "needs review" count matches the review queue**, no longer counting a payment the import linked to a loan.
- **A split charge is no longer flagged as unusual against a category it was split out of**, and it no longer skews the usual amount for that category.

## [1.55.4] - 2026-10-20

### Fixed

- **"More to check" opens on the Dashboard.** The rules card's "+N more to check" link led to an
  import screen with nothing to check. It now opens the rest of the list in place, with the same
  Check and Dismiss buttons, and the card has a Dismiss all for the imports it lists.
- **Archived categories are never assigned automatically.** A rule that points at an archived
  category no longer files anything (it is kept, and works again if the category is restored),
  guesses never pick an archived category, and picking one by hand no longer creates a rule.
- **The category list stays open while you scroll it.** Scrolling or dragging the scrollbar of the
  category list closed it. It now stays open, and follows its field when the page scrolls or the
  window resizes.
- **A split transaction is no longer listed as Uncategorized.** A transaction split across
  categories showed under Uncategorized when that group was opened, though the group's count
  left it out.

## [1.55.3] - 2026-10-13

### Fixed

- **A file imported from Set it up leaves the import list.** Importing a file from Set it up (or View
  rows) and going back to the list used to show it still waiting, and opening it again said the file
  was no longer held, as if the import had not happened. The file now leaves the list, and what it
  added shows above the list with the results of Import all ready.
- **Import results mention unreadable rows.** The results above the import list now say how many
  rows of a file could not be read, when there were any.

## [1.55.2] - 2026-10-13

### Fixed

- **Set it up keeps the file.** After opening a file from the import list with Set it up, changing
  the Account or the Import profile showed "No file uploaded" with no way to choose a file. The file
  now stays on the screen however often either one is changed.
- **Add a bank works on the file you are setting up.** From Set it up, Add a bank (at the top of the
  page and in the note about a bank the app does not know) opens on that file's columns instead of
  asking for it again. Once the profile is saved, **Import** with the file's name takes you back to
  that file, with the new profile ready to use.
- **A file that has been cleared away says so.** Files waiting to be imported are cleared out after
  a day or two. Opening one after that now says "This file is no longer held on the server. Choose
  it again." beside a place to choose it, instead of an error with nowhere to go.

## [1.55.1] - 2026-10-06

### Security

- Updated dependencies that had published security advisories. Nothing about how the app works
  changes.
  - Runtime dependencies: `next` 16.3.8, `sharp` 0.35.5, `nodemailer` 10.0.15, `adm-zip` 0.6.1,
    `undici` 7.30.0 and `source-map-js` 1.2.2.
  - Build and test tools, which never reach an install: `vitest` 4.1.11 and `esbuild` 0.25.12.

## [1.55.0] - 2026-10-06

### Added

- **A full page for recurring charges**, opened from **See all recurring charges** on Insights. It
  lists every merchant on a rhythm, with no limit: what it usually costs, about how much that is a
  month, when it last charged and when its rhythm says the next charge is expected. Pick an
  **Account**, show only Known recurring, Looks recurring, Forming or **Late**, and sort by monthly
  amount, next expected, last charge or merchant. The choices are part of the page address.
- **Late.** A merchant you marked or track that has not charged for more than 7 days past its
  expected date is tagged Late and stays on the list instead of dropping off. After a card is
  replaced, pick it under Account and show Late. Late merchants are not counted in the
  about-a-month figure.
- **Forming merchants are listed**: two charges about a month or a year apart, one short of a
  rhythm, each with Mark recurring and Not recurring.
- **A price that went up** shows on the merchant's row, up from the usual amount to the new one.
- **Expected charges in Coming up.** On the Dashboard, each merchant you marked recurring that
  charges on a rhythm shows its next charge, tagged Expected, at about its usual amount. Expected
  rows are estimates and are not in the card's totals or in what is left to spend.

### Changed

- **Recurring charges on Insights is a summary**: how many merchants are Known recurring and about
  how much they come to a month, how many are late, how many Looks recurring are left to review and
  how many are forming.
- **The Transactions row menu toggles the mark**: Mark recurring, or Unmark recurring once marked.
  Not recurring is set on the full recurring charges page; a merchant marked that way shows
  Clear "not recurring".
- **Mark recurring in the bulk bar skips transfer rows**, so the count is the merchants actually
  marked.
- **A merchant you marked reads a rhythm from two charges** about a month or a year apart, so it
  gets a next expected date sooner.

## [1.54.0] - 2026-10-06

### Added

- **An Insights page**, under Planning after Reports. It holds **Recurring charges**, moved here from
  Loans & Coverage, and the whole **Needs a look** list; the Dashboard keeps its short version and
  links to the rest with **All insights**.
- **Known recurring and Looks recurring.** Recurring charges is now two lists: merchants you marked
  or already track, and merchants whose charges show a monthly or yearly rhythm. A merchant you
  marked stays on the list after a single charge. Each row names the accounts the merchant charged.
- **Mark recurring and Not recurring**, on the Insights card and in each Transactions row menu, with
  **Mark recurring** in the bulk bar too. A mark is saved as a rule on the merchant; **Unmark** takes
  it off, and an admin sees every mark under Settings → Merchant rules.
- **An Account filter on Recurring charges.** Pick a card to list every merchant that charged it —
  the list to work through when a card is replaced. The choice is part of the page address.
- While a ledger is new, the card counts the merchants that have charged twice about a month or a
  year apart, so an empty list says what it is waiting for.

### Changed

- Loans & Coverage no longer shows Recurring charges; one line points to Insights.

## [1.53.1] - 2026-10-01

### Changed

- **One file button on a computer.** The receipt card shows a single **Choose a file** button on a
  desktop. A phone or tablet shows **Take a photo** beside it, which opens the camera.
- **The figures a read found are folded away.** Under a receipt, the amount and date in use come
  first, each with the words beside it on the receipt. The rest sit under **Other figures** as
  short buttons; tap one to use it instead.

## [1.53.0] - 2026-10-01

### Added

- **A bill asks for its amount.** Adding a bill now takes **Amount due** and **Due date** and writes
  them as its first installment. A plan with several dates adds the rest on the bill's page; a bill
  that comes back each cycle takes the next from the e-bill you attach. The list row shows the next
  amount beside the due date, and how many are unpaid with the total when there are several; the
  bill's page leads with its next payment.
- **You can see what the receipt reader read.** Under each receipt, **What was read** opens the text
  line by line, and the amounts and dates it found are offered as buttons with the words around
  them — tap the one you meant. A read that finds nothing now says so instead of showing "Read".
- A second file control on the receipt card, so a phone can pick an existing photo or a PDF rather
  than only opening the camera.
- An attached e-bill fills a bill's amount due and due date — on the add form and on the bill's own
  page.

### Fixed

- **A tilted phone photo of a receipt reads.** Three faults in the image pipeline, each measured on
  rendered receipts: detection boxes were scored over their bounding box instead of their polygon,
  so every long line at a few degrees of tilt was thrown away; the crop window was not rotated
  with the image, so lines were cut and digits dropped; and a dark countertop was taken for ink,
  so the deskew turned a level receipt ten degrees. Lines are now grouped along the text angle, a
  page saved sideways is turned before reading, and the fallback engine gets the same
  preprocessing. A photo that read 86 percent of its characters wrong reads every word.
- **An e-bill PDF reads as lines**, not as one paragraph per page, so the vendor, total and dates
  are found. Reading stops at twenty pages.
- The receipt reader no longer guesses a total from the largest number on the page. No total line,
  no total — a blank you fill beats a wrong figure you have to notice.
- The browser crop no longer rejects a long receipt photographed whole; the preview is larger and
  the countdown longer; a scan that falls back to the whole photo says so.

### Changed

- The receipt card says "nothing leaves your network", which is what is true from a phone.

## [1.52.0] - 2026-09-28

### Added

- **Each account can say how often it is imported.** Settings → Accounts → Update account gains
  "Expect an import": Household default, Weekly, Every two weeks, Monthly, Yearly, or Never remind
  me. The existing "nothing imported lately" reminder reads each account's own setting and falls
  back to the household number for the rest, so a card imported monthly and a savings account whose
  statement comes once a year stop nagging on the same schedule. Nothing changes until you pick one.
- **Confirm every group.** The grouped-by-category view of Transactions — where the dashboard's
  rule-review card sends you — gains one button above the groups that does what ten "These are all
  correct" presses did: every transaction in the view stays in the category it has and is marked
  set by hand. Anything with no category yet is left for you to pick, and the message says so.
- **A one-line installer for a Windows PC** (`install/windows-quickstart.ps1`). The existing
  Windows script installs from source: it needs the repo and it builds the image. This one needs
  neither — it checks hardware virtualization, installs Docker Desktop with `winget` if it is
  missing, pulls the same prebuilt image the NAS install uses, starts it, adds a Start Menu
  shortcut and opens the browser. A machine with virtualization turned off in its BIOS is told so,
  with the setting named for both Intel and AMD, before anything is downloaded, and a machine
  missing WSL2 is offered the one elevated command that installs it — Docker Desktop answers
  `docker --version` perfectly happily while its engine has nothing to run on, so that case has to
  be named rather than waited out. A compose file the Docker parser cannot read is replaced on the
  next run instead of being kept out of politeness.

### Changed

- **The weekly and monthly summaries open with `Last import <date>.`** A summary fires on a clock
  whether anyone imported or not, so it now says what it is built on. Date only — which accounts are
  behind stays the reminder's job. A member who sees only their own accounts gets their own date.
- The stale-import reminder's subject names the account's own threshold when one account is
  overdue, and says "N accounts are overdue for an import" when several are, since their
  thresholds may now differ. The Settings → Notifications field for it is labelled as the household
  default.

## [1.51.0] - 2026-09-20

### Changed

- **A loan payment entered after the fact now rewrites the cycles it belongs to.** Before this,
  a back-dated payment left the already-posted cycles alone and wrote correction rows at the
  bottom. The totals were right, but the table was not readable: every charge after the payment
  had been worked out on a balance that had not been reduced yet, so a cycle could show interest
  that no reader could reproduce from the balance printed beside it — and each correction re-listed
  every earlier payment while carrying only its own share. Those cycles are now deleted and posted
  again from the payment's date, so a payment entered months late lands exactly the ledger it would
  have if it had been entered on the day.

  **Before updating:** the interest rows on a loan with back-dated payments will change, and its
  balance may move with them. Nothing behind a statement is touched — the re-cut stops at the
  newest figure you reconciled, and a rate corrected after the fact still posts as a dated
  correction rather than a rewrite.
- **The ledger opens on demand.** The loan page carried the whole table, which pushed everything
  below it off the screen on a long loan for something nobody wants open all the time. The card
  keeps the last four entries; **Show the full ledger** opens the rest in a dialog — 25 entries a
  page, with the pager at the bottom, and the by-month grouping moved in there with the table.

### Added

- **A way to clear one row off Needs a look.** A charge that had been looked at and judged fine sat
  on the dashboard for a fortnight regardless. **That's fine** takes that one finding off the card.
  It is a verdict on one charge, not on the merchant: the next odd charge at the same place is a
  new finding and still appears.

### Fixed

- The total on Loans and on Who owes us ran off the right edge of the card when the note about
  untracked balances sat beside it. The note is part of the card's own description now.

## [1.50.1] - 2026-09-19

### Fixed

- The kind filter on Loans & Coverage rendered as a blob on a phone. Six options wrap onto two rows
  at that width, and the control's shell was a full pill radius — right for the two- and
  three-option controls it was built for, wrong around a two-row box.

## [1.50.0] - 2026-09-19

### Added

- **Record a payment on a loan by hand, on any past date.** A payment that never came through an
  import — cash, an e-transfer, or a month of them entered after the fact — had no way in: the only
  route was to import the transaction first and link it. It is written as an ordinary transaction
  and linked to the loan, so budgets and reports still count it, and a back-dated one is applied in
  the cycle it belongs to with the interest worked out again from there.
- A loan with a rate and no balance now says so, and offers the field it needs. Previously it showed
  a dash and no ledger, with nothing on the page explaining why.

### Changed

- **Edit opens in a dialog**, the same shell Rename and Note use on Transactions: backdrop, focus
  trap, Escape, and focus returned to the button afterwards. It used to replace the page in place at
  a fixed 42rem, which on a wide screen read as a card rendered at half width.
- The ledger's grouping control shows which view is on — "Every entry" and "By month" as two
  options — instead of one button whose label never changed.
- The Reports filter row lines up: two of its fields carried hints inside a bottom-aligned row,
  which pushed those controls out of line with the rest. The hints are one sentence under the row.
- The balance field on a new loan says what depends on it.

## [1.49.0] - 2026-09-19

**Before updating:** balances on loans **with a rate** may move again. Three rules changed together:
a payment is now capped at what was owed on the day it landed, interest charged and not yet paid is
carried forward rather than quietly dropped, and a statement supersedes every period that BEGAN
before it. The dashboard's **What we owe** also includes interest built up since the last charge, so
it will read higher than in 1.48.0 even where nothing else changed. Loans without a charging method
do not move at all, and nothing is deleted: every figure appears as a dated row you can read.

### Security

- Household budget figures are no longer reachable by a member limited to their own records. The
  "apply this suggestion" action computed the figure from the whole household's history and printed
  it in its confirmation message; the same gate now covers setting a limit, copying last month
  forward, rollover and the savings target.
- Linking a transaction to a loan, unlinking one, and undoing a rule's link all check that the
  person may see both the transaction and the loan. Two of the three checked neither.
- Two settings actions that preview a rule's effect had no same-origin check. A test now walks every
  server action in the app and fails if one is missing it.
- A staged receipt belongs to whoever uploaded it: another member polling its id is told nothing.
- Downloading a stored receipt now honours the forced-password-change gate, like every other export.
- The health endpoint no longer names the build or repeats a database error to an unauthenticated
  caller; both are logged instead.

### Fixed

- **The ledger and the balance column agree.** They were computed three different ways and differed
  by a cent or two, and the difference was then written down as an interest correction — a loan
  could read $0.00 on its card, $2.03 on its ledger, and announce itself paid off, all at once.
- A statement typed with the wrong year can be **withdrawn**. The row stays in the history, marked,
  and the balance returns to the statement before it. Previously the newest date governed and the
  correct statement, being older, could never win.
- Statement dates are bounded: not after today, not before the loan started.
- A payoff projection on a line of credit charged one day's interest per month, so a balance that
  was barely moving was told it would clear in five years.
- Deleting a transaction, or undoing an import, now brings the loan's postings up to date instead of
  leaving them counting a payment that no longer exists.
- A rules re-run no longer clears a transfer flag somebody set by hand or by assigning a loan
  payment — which had been moving real money back into spending totals.
- Un-flagging a transfer holds against a `contains` rule that would otherwise re-apply it.
- Deleting a split transaction no longer teaches the categoriser the wrong thing.
- A SimpleFIN sync where one bank failed no longer advances the window past the outage, and the
  automatic path now reports it.
- Month close compares the sync against the household's own day, not UTC's, so a month cannot close
  a day early.
- A savings goal being fed a token amount says nothing rather than projecting the year 4551.

### Changed

- **Contracts & Coverage is now Loans & Coverage**, everywhere: the menu, the page, the back link,
  the dashboard card and the transactions row menu had five names for one destination.
- The loan page shows **one** figure in large type — Owing today — with the balance and this cycle's
  accrual as a sentence under it. The separate balance card is gone for a loan with a ledger.
- "What we owe" on the dashboard is that same figure, summed, so the total and the rows agree.
- Loan names on the dashboard link to the loan.
- Notification settings are grouped into money, loans and goals, and the app itself.
- The ledger table stacks properly on a phone, its interest rows open to show the working instead of
  hiding it in a hover tooltip, and long ledgers show the most recent hundred entries first.

### Added

- Filter Loans & Coverage by kind: loans, bills, subscriptions, contracts, warranties.
- An "Interest accrued to date" column in the ledger spreadsheet.
- The reconcile preview compares against the app's estimate **for the statement's own date**, not
  for today.
- Four indexes, and a glossary entry each for Owing today, Accrued, Principal and Basis.

## [1.48.0] - 2026-09-19

**Before updating:** loans that already say how their rate is charged will show a **higher balance**
after this update — the interest posted since their last statement, which the app was estimating but
never adding. Loans without a charging method do not move at all. Nothing is deleted and nothing is
rewritten; the new figures appear as dated rows you can read.

### Added

- A loan with a rate now shows a **ledger laid out like a bank statement**: every payment, every
  amount drawn, one "Interest posted" line each cycle, and what has accrued since. Columns for the
  payment, the interest, the principal and the balance after each line.
- The cycle runs from **the day of the month the loan started**, not from the 1st. Borrowed on the
  17th, it posts on the 17th. You can change the day if your lender bills on a different one.
- Interest accrues **daily, on what you actually owed that day**. Pay $5,000 on the 15th of a
  $10,000 month and that month costs $60.48 rather than $83.33.
- **A payment recorded late does not rewrite history.** If it belongs to a cycle that already
  posted, the ledger adds one "Adjustment" line dated the day you recorded it, and the total comes
  out the same as if it had been there all along.
- Hover an interest line for the rate, the average balance it was worked out on and the day count —
  enough to check the charge against a statement by hand.
- Interest posts every night and again whenever a payment lands, so nothing waits for you to open
  the page. A machine that was switched off catches up when it starts.
- **Download the ledger as a spreadsheet**, and a "by month" view that collapses it to one row per
  cycle.

### Changed

- A rate now has to say **how it is charged**. New loans default to a yearly rate charged monthly,
  which is what most car, personal and bank loans are. Existing loans with a rate and no method show
  a banner and are left exactly as they are.
- A loan's balance is recorded **as of a date**, and a new loan's opening figure is dated the day it
  was borrowed — so a loan entered late already shows the interest it has run up.
- "You set this on" shows the **statement's own date**. It used to slice a UTC timestamp, so an
  evening save could print tomorrow.
- A rate you change asks **when it starts applying**. Cycles that have already closed keep the rate
  they were charged at.
- The debt chart no longer carries today's interest back through last year, and can show how much of
  the debt is interest.

- A statement that arrives as a **CSV** now fills the reconcile form. The columns are detected, with
  a picker when it is unsure or when you disagree, and the choice is remembered for that loan.
- **"Keep this statement with the loan"** stores the PDF alongside it, and is on by default.
- Six new notifications: interest was added to a loan, no payment on a loan this period, time to
  check a loan against its statement, a loan is paid off, you reached a savings goal, and a savings
  goal is behind pace. The two that ask something of you are off until you switch them on.

## [1.47.0] - 2026-09-18

**Before updating:** this adds a column and a table, and changes nothing you can see until you
choose how a loan's rate is charged. Every existing loan keeps the balance and the figures it has
today.

### Added

- **Interest on loans, at last.** The app stored an interest rate and did nothing with it. Tell a
  loan how its rate is charged and it works out what this month costs, what a year would cost if the
  balance stayed where it is, how much has built up since your last statement, and how much of each
  payment went on interest rather than the loan.
- **Six ways a rate can be charged**, because households meet all of them: interest-free; a yearly
  rate with a twelfth each month; compounded twice a year for Canadian mortgages; a monthly rate; a
  yearly rate on the original amount for the "5% a year on the $10,000" agreement; and worked out
  daily for a line of credit. The Canadian option matters — dividing a yearly rate by twelve
  overstates a $300,000 mortgage by roughly $156 a year.
- **Reconcile to a statement.** The app cannot reproduce your lender's arithmetic and does not
  pretend to, so instead it is correctable: type what the statement says and that becomes the new
  starting point, with a record of how far the estimate was out. Each one is kept, so over time you
  can see whether the estimate runs high or low for that lender. Hand it a PDF or a CSV and it fills
  in what it can find — showing the words around each figure, so you can see why it chose one — and
  still waits for you to confirm.
- **Two figures that are not estimates.** How much the balance moved between two statements beyond
  the payments you linked is exactly what the lender added, fees included. And the interest figure
  your own statement prints, once you enter it, totals across statements with no arithmetic of the
  app's own.

### Changed

- **The payoff date takes interest into account** for a loan with a rate set, instead of dividing
  the balance by recent payments — which on a mortgage was optimistic by years, and would have made
  the dashboard contradict the loan page. It says nothing at all when a payment does not cover the
  month's interest, and when a line of credit is being drawn on.
- **What is owed includes interest charged but not yet paid**, on the loan card and in net worth.

### Fixed

- **A payment dated before your latest statement no longer moves the balance twice.** A statement
  figure already contains everything up to its date, so such a payment is recorded without being
  applied again — which also means removing one can no longer push the balance above the figure you
  confirmed.

## [1.46.0] - 2026-09-16

No migration.

### Changed

- **Looking at a file no longer commits you to it.** Opening a file from the list offered one way
  out — import it — with the way back a small link at the top of a page long enough to scroll it out
  of sight. Import, **Discard this file** and **Back to the list** now sit together at the point the
  decision is made. Discard drops that file and leaves the rest of the batch alone.
- **History is behind a button.** It is a reference — what came in, and the undo beside it — not
  part of importing, so it no longer sits under the thing you are working on. **Show history** on
  the file list opens it. It is gone entirely from the single-file view, where it answered a
  question nobody was asking at that moment.

### Fixed

- **Notes in the source no longer quote the person who reported a problem.** Comments throughout the
  codebase recorded bug reports as verbatim quotations. This is a public repository; the wording was
  replaced with plain descriptions of the defect, which is all the code ever needed.

## [1.45.0] - 2026-09-15

No migration.

### Changed

- **Opening a file from the list goes straight to its rows.** Clicking a file took you to a screen
  asking you to choose a file — the one you had just clicked — and you had to press Preview to see
  what you came to see. It now reads the rows on the way in and lands on them, and the card names
  the file instead of offering an empty drop zone. Each row says what clicking it will do: **View
  rows** for a file that was recognised, **Set it up** for one that needs you.
- **The list says what each file will actually import.** It used to say "7 rows", which reads as a
  promise to add seven when six of them are already in the account and only one is new. Each file
  now shows its rows, how many are already here, and how many will arrive — the same figures the
  preview screen itself reports. The confirmation before a group import counts transactions rather
  than rows.

### Fixed

- **History is back on the import page.** It used to sit at the bottom of the single-file screen,
  so when the file list became what the page opens on, "what did I import, and can I take it back"
  was one click out of reach. It is at the bottom of the list again, undo included.
- **A file the app could not place no longer arrives with an account already filled in.** Opening
  one from the list pre-selected the first account in the list, which is exactly the pre-armed
  wrong answer this app removed a release ago — and importing into the wrong account writes a
  second copy of every row rather than merging. The pickers start empty again.

## [1.44.1] - 2026-09-15

No migration. No change to the app — v1.44.0's own release build failed on a test of the new import
screen, so no image was ever published for it. This is that release, with the test corrected.

### Fixed

- **A test of the new import screen looked for its words in the wrong place.** It searched the whole
  page for each status name, and the explanation added above the list names every one of them, so
  each was found twice. It now reads the labels on the rows themselves.

## [1.44.0] - 2026-09-15

No migration.

### Added

- **Drop every statement at once.** The import page used to take one file at a time, so ten
  downloads meant ten trips through the same three steps. Drop the whole lot now — or a zip of them
  — and each one is read and sorted before anything is written. The ones it recognised import
  together after showing you what it is about to do; anything it could not place says why and waits
  for you. Click any file to open it in the ordinary import screen, unchanged.
- **A file you already imported says so up front.** It was always safe to import one twice —
  matching rows are counted as duplicates and left out — but you only found out after picking the
  file and waiting for it. Now it is marked before you do anything.
- **Zip files are opened for you.** A zip of statements is unpacked and its contents join the list.
  Nested archives are listed rather than opened.

### Fixed

- **A filename used by two accounts no longer picks one of them.** Where a file went last time is
  one of the hints used to guess its account, and it took the most recent answer without checking
  that earlier ones agreed. A bank that names every export the same thing could therefore point at
  whichever account was used last. It now says nothing when the history disagrees.

## [1.43.0] - 2026-09-15

No migration.

### Changed

- **An over-budget bar now shows how far over.** A category at 117% of its limit and one at 370%
  both drew the same full red bar, so the one that was nearly four times over looked identical to
  the one that had just tipped past. Past the limit the bar's track now stands for the whole spend
  and a notch marks where the limit fell, so the overshoot is the gap after it.
- **The dashboard's budgets card says how the categories are doing.** Its heading used to repeat
  the month's budgeted figure word for word from the headline at the top of the page, and add a
  "spent in total" that was a different number again (it counted categorized rows only, while the
  headline counts everything). It now says how many categories are over their limit.

### Fixed

- **The supporting tiles no longer leave a blank cell.** Four of the six tiles on the dashboard
  appear only when they have something to say, so the row could end with a gap that read as a tile
  that failed to load. Each row is filled now, at every count.

## [1.42.1] - 2026-09-15

No migration.

### Fixed

- **A missing contract page reported itself as found.** The loading placeholder added to Contracts
  & Coverage in v1.42.0 also covered the individual item pages beneath it, and a page that starts
  drawing before it knows whether the item exists has already told the browser it found something.
  Opening a contract that is not there showed the right "not found" screen but reported success
  underneath — harmless to look at, wrong for anything checking links. That page loads without a
  placeholder again; Dashboard, Budgets and Goals keep theirs.

## [1.42.0] - 2026-09-15

No migration.

### Changed

- **Charts load when you reach them, not before.** The charting library is by a wide margin the
  largest thing this app sends to a browser, and it was being sent on first load of both the
  dashboard and Reports — so a household that never scrolled to a chart paid for it before the page
  was usable. The charts now arrive on their own, behind a placeholder the same size, so nothing
  moves when they land.
- **Four more pages show something while they load.** Every page in this app runs its queries when
  you ask for it, and only two had a placeholder — so on anything slower than a laptop, clicking
  Dashboard, Budgets, Goals or Contracts & Coverage looked like nothing had happened. They now show
  the shape of the page while it is being built.
- **One way to build a button.** Forty-one files were writing out button classes by hand instead of
  using the builder that exists for it, which is the kind of drift that makes two buttons on one
  screen slowly stop matching. Nothing looks different; there is now one place to change it, and a
  test that keeps it that way.
- **Every text size in the app has a name.** The scale had ten hand-written one-offs filling its
  gaps — two of which were the same size written two different ways. The sizes the app had already
  invented are now part of the scale (an 11px label step, a 15px step between small and base, and
  the page-title size), so they can be adjusted in one place instead of forty.

## [1.41.2] - 2026-09-15

No migration.

### Added

- **A rule that links a payment to a loan now says so, where you will see it.** Matching rules go
  on merchant text, and a repayment often arrives as something generic like "E-TRANSFER" — so a
  rule broad enough to catch yours can catch other things too, and a wrong match moves a loan
  balance. The dashboard now lists the links a rule made in the last 30 days, each with a button to
  undo it, and puts the balance back when you do. Links you made by hand are never listed: you
  already named those. The card disappears when there is nothing to check.
- **Saving a matching rule tells you how broad it is.** If the text you typed already matches more
  than a handful of transactions you have, the confirmation says how many, so "E-TRANSFER" does not
  look the same as "E-TRANSFER SAM" until the next statement arrives. It never refuses the rule —
  it is your bank's wording and you may have a good reason.

### Changed

- The pack-update notice will not start applying itself. Dismissing it has been possible since
  v1.37.0; auto-applying was considered and refused, because a preset update that applied itself
  would be the one place in this app where how your money is categorised changes without you
  saying so.

## [1.41.1] - 2026-09-15

No migration.

### Fixed

- **A correction now edits the rule that actually decided the row.** If an amount rule covers the
  charge you are correcting, that rule changes — not the merchant's general rule sitting behind
  it. Before this, you could correct a $130 insurance charge, watch it take, and see the next
  import file it the old way, because the amount rule still won and still held its old answer. The
  one case it will not guess at is two overlapping amount rules both covering the same charge:
  there it edits the general rule and leaves both alone, rather than changing one you were not
  looking at.
- **A loan or bill rule no longer matches a payment nowhere near the expected amount.** The
  matcher was merchant text and nothing else, so a rule broad enough to catch "he repays me by
  e-transfer" caught every other e-transfer — and a wrong match there moves a loan balance. It now
  checks the item's own recorded billing amount, with a deliberately generous band (half to double)
  so ordinary variation still matches. An item you have not told what it bills is unchanged.

### Added

- **A negative month gets one line of context.** When a month ends in the red the dashboard says
  how many of your recent months ended with money kept, instead of turning six things red and
  saying nothing. It stays quiet on a first run, where there is no history to say anything honest
  with, and on a month that ended fine.

## [1.41.0] - 2026-09-15

No migration.

### Changed

- **The dashboard body is two columns on a wide screen.** It was one column of cards at identical
  weight, so "7 transactions need review" and "a warranty expires in 83 days" looked equally
  urgent and the page never answered the question you actually open it with — is this month okay?
  Now the left two-thirds carries what asks something of you (things worth a look, rules to
  review, bills coming up, the month's budgets) and the right third carries what you read
  (contracts expiring, what we owe, who owes us). The column is the ranking: nothing gained a new
  colour, a badge or a shadow to say the same thing a second time.

  On a phone it is one column again, in that same order, so the act-on-this cards still come
  first. The right-hand column disappears entirely when it has nothing in it — which is what a
  household member who only sees their own spending gets, since loan balances are hidden from
  them — rather than leaving a third of the page blank.

## [1.40.0] - 2026-09-15

No migration. A design pass over the whole app, from an audit and a design review.

### Added

- **The nav rail shows the sequence it always described.** The ten entries are grouped —
  **This month** (Dashboard, Transactions, Review, Import), **Planning** (Budgets, Goals,
  Contracts & Coverage, Reports), then a hairline and the back office. The list has followed the
  order money moves through the app since it was written; nothing ever rendered that, so it read
  as ten identical doors. A group a viewer can see nothing in is dropped rather than heading an
  empty list.
- **The month's headline figure has a ground.** "Spent this month" sits on its own band instead of
  in a box identical to the one holding "Top merchants" further down the page.

### Fixed

- **Category dropdowns were clipped inside dialogs.** The listbox was absolutely positioned inside
  a container that hides overflow, so a category list opened low in a dialog was cut off by its own
  box — the split editor, recategorize, and the Create-a-rule dialog added in v1.39.0. It now uses
  the same technique the row menu has used since v1.15.0.
- **Two contrast failures.** Table headers (and the transactions day headers, and the import step
  chips) sat at 4.32:1 against their background, under the 4.5:1 floor for normal text. Every
  input, select, textarea and secondary button had an edge at 1.53:1, against a 3:1 floor for the
  boundary of a control. Both are now measured by a test rather than asserted in a comment.
- **Reduced motion switched off feedback, not just decoration.** Anyone who asks their system for
  less motion also lost the loading skeletons and the save spinner. A spinner frozen at one frame
  reads as an app that has hung, which is the opposite of what it is for. Those keep moving;
  everything else still stops.
- **The sticky header repeated the page title.** At desktop width it printed the section name that
  the page heading renders in full just below it. It stays on a phone, where the rail is gone and
  the heading scrolls away.
- **The page guide wore the notice colour.** "What is this page for?" used the same blue as a real
  statement about your money ("Viewing March 2026. Net worth still reflects today"), on nine pages,
  so the colour stopped meaning anything. The guide is a quiet panel now.
- **The crash page ignored dark mode** — a white page at the worst possible moment. It follows the
  system setting now.
- **The theme toggle's three buttons were too small to hit on a phone** (~28px against the 44px
  floor every other control keeps).
- **The browser tab icon 404'd on every page load.** The icons were always there; nothing pointed
  the tab at one.

### Changed

- **One chip shape.** The two chip components rendered side by side on the dashboard at different
  paddings and weights. Both vocabularies stay — colour-named for warranty status, which is
  specified by colour; meaning-named elsewhere — but there is now a single shape.
- **Section titles outrank the cards inside them.** A section heading was 11px uppercase grey while
  a card heading was 16px semibold; "Goals" read as subordinate to "Top merchants", which titles
  one card inside it.

## [1.39.1] - 2026-09-14

No migration.

### Changed

- **Amount rules can be one-sided from the row menu, in one click.** A rule fenced tightly around
  what a charge costs today stops matching the year the price goes up, and the charge quietly falls
  back to whatever the merchant's general rule says — visible only as that rule's "Affects" count
  drifting toward 0. **Create a rule…** now asks what shape you want: *Any amount*, *About $X*
  (a window around this charge, still the default), *More than…* or *Less than…*. Two one-sided
  rules meeting at a split point between two policies — "less than $200" and "more than $200" —
  cover every amount between them, so a price rise of any size still lands on the right side and
  there is no gap left to fall into. One-sided rules always worked; this makes the durable shape
  the easy one instead of something you had to know. The help page and the rules form both say so.

## [1.39.0] - 2026-09-14

Migration 0024 shipped in v1.38.0 and did nothing; this is the release that uses it. Rules can now
be about an **amount** as well as a merchant, and a rule can name a **person**. Nothing you already
have behaves differently — every existing rule is unbounded, and an unbounded rule works exactly as
it always did.

### Added

- **A rule can be about an amount.** Two policies with one insurer differ only by premium, so a
  rule that sees the merchant text alone cannot tell them apart and whichever category you saved
  last claimed every charge from that company. A rule can now carry a range — "$125.00 – $155.00" —
  and only fires when the charge falls inside it. Two rules for one merchant can hold different
  ranges, which is the whole point. A rule with a range beats the merchant-wide rule when both
  match, and the narrower of two ranges wins. The range is compared against the size of the charge,
  so a refund of a premium files with the premium.
- **A rule can name a person.** A new rule kind that sets who a transaction belongs to.
  **Household** is a real choice, not an absence: it stops the card map and the account owner
  deciding for you. At import a person rule wins over the card the charge was made on and over the
  account's owner — a payment for one person's policy charged to another's card lands on the right
  person. It never runs on its own afterwards: a person you set by hand stays set, and "Run rules"
  does not touch the column.
- **Create a rule… on a row's menu.** One dialog: the amount range prefilled from the row you
  opened it on (about ±10%, editable, and you can turn it off), a category, and a person. **Preview**
  says how many transactions match and how many would actually change, and writes nothing; the
  second press creates the rule — up to two, since a category and a person are separate rules — and
  applies them to the transactions from that merchant. Split rows are left alone and the result
  says how many.
- **The rules page shows both.** The Match column prints a rule's range beneath its match type, so a
  rule whose "Affects" has drifted to 0 explains itself rather than looking broken. Person rules
  carry a **Person** badge and name the person, or "Household". The rule form gained the range and
  the person, which it had to: the form saves by a rule's identity, and the range is now part of
  that — without the fields, editing an amount rule would have silently rewritten the merchant-wide
  one instead and reported success.
- **The import summary counts rule matches.** "8 rows to Alex, 3 rows by rule, 2 rows to the account
  owner" — previously a row a rule decided was reported as having fallen back to the account owner,
  which is the one thing that had not happened to it.

### Fixed

- **Assigning a transaction to a bill said nothing and left its editor open.** The write landed,
  the dialog stayed over it, and no message appeared anywhere. It now closes on success and reports
  what it did, and stays open on a refusal with the reason beside the bill and installment you
  picked. Deleting a transaction was silent for the same reason and now reports too.
- **The file drop area showed the browser's own grey "Choose File" widget.** That control is drawn
  by the operating system and cannot be styled, so on a dark page it was a pale rectangle that
  matched nothing and printed the filename a second time. The zone is the app's own now; the input
  is still there, still reachable by keyboard, just not painted by the OS.

### Changed

- A pack never carries a person rule or a rule with an amount range, in either direction: a person
  is a user id that means nothing on another install, and a range is your own statement figures.
- Deleting a person rule is delete-only, the same as a "not a transfer" override. Clearing one would
  write Household, which asserts something rather than reverting anything, and nothing records who
  the transaction was on before.

## [1.38.0] - 2026-09-14

Migration 0024 (`merchant_rules` amount bounds and an attribution column). Nothing uses the new
columns yet — every rule you have keeps behaving exactly as it did.

### Added

- **The import page reads the file the moment you choose it.** The account and the import profile
  are set from what is in the statement before anything is pressed — previously they were set when
  you pressed Preview, which is after the card tells you they have been. Both selects, and Preview
  itself, stay disabled until there is a file: they are answers about a file, and before there is
  one they were showing whichever account happened to be there last. When the file cannot be placed
  — no profile reads it, or nothing says which account it belongs to — the picker is left **blank**
  rather than pre-armed with a guess, Preview refuses until you choose, and the page says so and
  points at **Add a bank**.
- **Assign a transaction to a bill.** A statement line that pays a bill can now be linked to that
  bill's installment straight from the row menu, the way loans have worked since v1.7.0 — pick the
  bill, and either take the installment due nearest that date or name one yourself. Nothing new is
  written: the installment is marked paid *by that transaction*. **Record payment** is still there
  for a payment that never appears on a statement (cash, a cheque), and it still writes a
  transaction, which is the difference between the two. Unlinking is unchanged, on the bill's own
  page.
- **A transaction you entered by hand can be deleted.** Until now nothing in the app could remove
  a transaction — undoing an import was the only path, and it only removes rows an import brought
  in — so a row written by **Record payment** on a bill stayed for good. **Delete transaction** is
  on the row menu for any row no import owns, and it asks first. What it undoes before the row
  goes: a loan balance it had moved goes back up, a bill installment it had marked paid becomes
  unpaid again, and anything the classifier learned from it is untrained. Imported rows still say
  so and point at Undo import, which is the operation that knows which rows an import alone
  covers. Every delete is recorded in Settings → Audit log.

## [1.37.0] - 2026-09-13

No migration.

### Added

- **Transactions has Previous page / Next page buttons.** The footer has counted pages for
  several releases — "Page 1 of 6" — while the list itself carried nothing to press, so every page
  after the first was reachable only by typing `?page=` into the address bar. The grouped view has
  had its own pager all along; the flat list now has the same one, in all three layouts (review
  mode, the phone card list, the desktop table), and it keeps whatever filters are already on.
- **Category pickers can be typed into.** Bulk categorize, the recategorize dialog and each part
  of a split are now a filter-as-you-type box over the same grouped list: typing matches anywhere
  in a category's name, not only at the start, so "Home Insurance" is reachable without knowing
  which branch it hangs from. A matched child keeps its parent on screen for context, and a
  matched parent keeps its children. The per-row picker inside the table is deliberately still a
  plain select — it changes one row in place and saves on change.
- **Drop a statement straight onto the Import page**, or click to choose one as before. The same
  control is one component, so the drop target is a real file input underneath: keyboard and
  screen-reader users reach it exactly as they did. Two files at once, or a file the page cannot
  read, are refused by name rather than silently taken.
- **The account and the import profile are now set from the file itself.** Uploading reads the
  statement first: each import profile you have is tried against it and the one that actually
  parses it wins, then the account is chosen from rows that account already holds — so two exports
  from one bank, which look identical, still land in the right place. Both pickers stay where you
  can change them, each with a line saying what was found and why ("4 of 40 rows in this file are
  already in Joint Visa"). When the evidence is thin — no overlap, two accounts on one profile —
  nothing is pre-selected and the page says so, because a statement imported into the wrong
  account writes a second copy of every row rather than merging.
- **The preset-rules notice can be put down.** After an app update, Settings said the Canadian
  merchant pack you have installed is older than the one the build ships, and there was no way to
  acknowledge it — the notice returned on every visit until somebody went to Merchant rules and
  applied the update. **Not now** dismisses it for that pack version. The update itself stays
  pending and Merchant rules keeps offering it with the same review-before-applying screen; the
  next pack version raises the notice again (UP-3).

### Changed

- **The help page now says why a loan payment the app matched for you is not renamed.** A row you
  assign to a loan yourself is renamed to say so; a row a payment rule matched keeps the wording the
  bank sent, because a rule matches on text alone and an e-transfer, a cash withdrawal or a bank
  draft can be for anything. Both carry the badge naming the loan, and both move its balance the
  same way. The behaviour is unchanged — it was simply never written down (R27).

## [1.36.1] - 2026-09-09

No migration.

### Fixed

- **"Check now" stayed on "Asking GitHub…" until the page was reloaded by hand.** The button's
  label was tied to the whole transition, and the action revalidated the entire Settings page — so
  after GitHub answered in a second or two, the button went on promising it was still asking while
  the server rebuilt every other card on that page: accounts, users, sessions, backups,
  connections, item types, merchant rules, audit and notifications. The check now refreshes only
  the Updates card, from the answer it already hands back, so the button reports the request it
  actually made. The other update buttons are unchanged: they write local state and return at once,
  with no network wait for a rebuild to hide behind.

## [1.36.0] - 2026-09-09

No migration.

### Changed

- **"On pace to go over budget" is a section of the weekly summary, not a message per category.**
  It was the last detector still working that way — up to five notifications a day, on a daily
  schedule, for a household that imports once a week. The projection now sits with the figures it
  belongs beside, under its own heading between `Over` and `Close`:

      Over
      Groceries: $180 of $100, $80 over

      On pace to go over
      Coffee: $45 of $50, on pace for $82

      Close
      Petrol: $160 of $200, $40 left

  Same arithmetic, same thresholds, same helpers — nothing about when a category counts as heading
  over has changed, and it still says nothing before the 7th of the month.
- **The three budget lists are now disjoint, and ordered by urgency.** A category used to be able
  to read as "close" while the projection said it would finish well past its limit — 90% of a limit
  on the 17th is not "close", it is heading for 164%. Each category is named once, under the
  heading that describes it best.

## [1.35.0] - 2026-09-09

Migration 0023 (`summary_frequency`). Fewer messages, each one worth reading.

### Added

- **Choose how often the spending summary is sent** — Settings -> Notifications now offers "at most
  once a day", "at most once a week" (the default, and what every install already did), or "only
  when I press Send". Nothing is sent in any mode unless transactions have arrived since the last
  summary, so a household that imports on Sundays gets a Sunday-ish rhythm whichever it picks.
- **Send a summary from the Import page**, beside the Close month card. That is where somebody is
  standing the moment they have finished importing, which is exactly when there is something new to
  say.

### Changed

- **What is coming due is ONE message, not one per item.** Three bills and two warranties used to
  mean five notifications in the same minute. They are now a single list, overdue first, with the
  counts in the subject so it can be triaged from the lock screen. Nothing is announced twice and
  nothing is lost: vendor and price still appear, on the same line.
- **Accounts that have gone quiet are one message a week naming all of them**, rather than one
  message per account per week.
- **Update notifications are for MAJOR versions only.** This app publishes most weeks and almost
  every release is a patch. Settings -> About still lists whatever is waiting; the difference is
  that a release which asks nothing of you no longer interrupts you. An update that was attempted
  and silently did not apply still notifies, whatever its size — that one does ask something.
- **A merchant rules pack update is no longer pushed at all.** It is on the Merchant rules page,
  and nothing breaks by applying it next month.
- **Hitting the savings target is a line in the monthly summary** instead of a notification on the
  day it happens — which, for a household paid monthly, was a push on payday every month.
- **Summary tables no longer use aligned columns.** Telegram sends plain text with no parse_mode,
  so a phone renders it in a proportional font and a column built by padding came out visibly
  ragged. Every line now reads `Name: $figure`, which is correct in any font.
- Retired the word "blown" from budget messages.
- **Send now also flushes any monthly summary that was waiting**, so pressing it after closing a
  month sends both, in the order they happened.

### Fixed

- **A month closed after the first one would never have been summarised.** Nothing in the app ever
  marked a month's summary as sent, so the oldest unsummarised month stayed at the head of the
  queue for ever and every later one sat behind it. Silent, because the per-month dedup keys made
  each repeat evaluation a harmless no-op. Shipped in 1.34.0 and fixed here before it could bite:
  the month-boundary reports now run from one owned loop that marks the month once every recipient
  and the family channel have been evaluated.

## [1.34.0] - 2026-09-08

Migration 0022 (`month_closures`). Notifications wait for your data instead of the calendar.

### Fixed

- **v1.33.0 never published an image.** Its `.dockerignore` tidy-up excluded `packs/`, which
  `src/lib/canadian-pack.ts` imports as a bundled module, so `next build` failed inside Docker
  while every test stayed green. The build context guard now reads the imports themselves and
  fails if any directory source code imports from is excluded.

### Changed

- **The weekly summary is sent only when transactions have actually arrived since the last one.**
  A household that imports once a week was getting a summary every week regardless — including
  weeks in which, as far as the app knew, nothing had happened. It now looks every morning and
  sends on the first one after its due day that has something new, so an import on Monday afternoon
  produces a summary on Tuesday rather than waiting six days for the next slot. The due day does
  not drift: it re-anchors to the weekday you chose.
- **Last month's summary waits until you say the month is complete.** Firing on the 1st to the 3rd
  meant reporting a month whose statements had not arrived. A card on the Import page lists each
  account and closes the month in one click, which covers every hand-imported account at once —
  including a quiet one with nothing to import, which no amount of guessing could have resolved.
  Accounts linked to SimpleFIN are judged by their own sync and need no confirmation, so a fully
  linked household never sees the card. The weekly summary carries a standing reminder while a
  month is open.

## [1.33.0] - 2026-09-08

No migration. Fewer, better notifications, and four safety nets on the upgrade path.

### Changed

- **Budgets are a section of the weekly summary, not a message each.** Four budgets over used to
  produce six Telegram messages, every one of them restating "Household X budget for September
  2026 is at" with a different name in it. They are now one block in the weekly summary, reading
  `Groceries: $180 of $100, $80 over` — whole dollars, no percentages, biggest overage first, with
  a total. Over and close are separate sections, and a category that is over is never also listed
  as close. Per-category budget alerts no longer fire; the two event ids and their settings remain.
- **Budget percentages round to two decimals** where they still appear. An alert really did read
  `Budget 98.61999999999999%`.
- **A restart no longer fires a burst of alerts.** Budget, anomaly and savings-target events are
  skipped on the boot pass; the daily and weekly catch-up that boot exists for still runs.

### Added

- **A verified backup before every upgrade**, on all three paths — the in-app Update button and
  both installer scripts, all calling one implementation inside the container so it behaves the
  same on Linux, Windows, macOS and Synology. The upgrade refuses if the backup fails, and the
  override appears only after you have been told why. `--skip-backup` / `-SkipBackup`.
- **The app refuses to start against a database written by a newer version.** Rolling an image back
  over a migrated database used to boot silently and serve a schema the code did not know.

### Fixed

- **"Send me a summary" now sends.** It queued the message and left it for the next five-minute
  tick, so nothing arrived while anyone was watching; it also claimed success whether or not
  anything had been queued, and refused outright for anyone who had routed the summary to their
  family channel. An explicit request now overrides the scheduled-delivery toggle, drains
  immediately, and reports what actually happened.
- **The dashboard summary button** matches the height of Add a transaction and no longer stretches
  the header row.
- **A crash checkpoints the database.** An unhandled rejection used to kill the process with the
  write-ahead log unflushed and the OCR marker uncleared, which the next boot could not tell from a
  real crash.
- **Local Docker builds no longer sweep the whole repository into the image.** The exclusion list
  was a denylist, so anything new shipped by default; the test now enumerates the repository root
  and fails on any entry nobody has classified.

## [1.32.0] - 2026-09-08

No migration. Two additions you asked for, and a family channel that finally speaks for itself.

The theme is notifications that were configured and stayed quiet, and screens that knew something
they were not saying.

### Added

- **Send a spending summary now.** A button on the dashboard sends the weekly summary on demand,
  and asks first whether it goes to you alone or to the whole household. It is the same report the
  schedule already sends — the last seven days by category, top merchants, budget progress and
  anything waiting to be reviewed — because two reports that mostly agree is how a household ends
  up reading two different numbers for the same week. Pressing it twice in a minute sends one
  summary, not two.
- **Expanding a category in the review view shows its transactions.** The grouped view's disclosure
  used to open onto three buttons and no rows, which is not what a disclosure triangle promises.
  Each category now previews its five most recent transactions and says "Showing 5 of 37", so the
  count above it and the rows below it cannot be read as contradicting each other.

### Fixed

- **The family channel stayed quiet unless somebody had the event switched on personally.** Its
  message was only ever written as a side effect of a member's own notification, so a household
  that had routed an event to the family channel — and switched it off for themselves, which is
  exactly what routing means — got nothing at all. The family channel is now a subscriber in its
  own right and is evaluated as itself. Nothing is sent twice: it takes its own pass only when no
  member's pass would have produced that message.
- **"See all N in the list" was a one-way door.** Drilling into a category from the review view
  landed on a filtered list with no route back. The view control restores the grouping but keeps
  the single-category filter, so it returned a group of one; the category chips clear the filter
  but not the grouping; and on a phone that control is folded away entirely, so there was no route
  back at any width except the browser's own back button. The drilled list now offers "All
  categories", visible at every width.
- **The restart screen said the app had crashed.** Asking for an update and then seeing "something
  went wrong… this usually clears on its own" thirty seconds later is the app failing to admit it
  is doing exactly what it was told to do. A planned restart now says so, and says what version it
  is restarting into.
- **An update check could hang with nothing bounding it.** Every request it makes now has a
  deadline, so a slow or unreachable GitHub fails as a check that failed rather than as a card that
  never resolves.
- **A warranty item's "has this ended" test existed in three places.** Version 1.31.0 added a guard
  that runs all three side by side so they could not drift apart silently, and left the merge for
  this release because the module they all wanted to share could not host a database predicate.
  There is now one definition, and the three copies are gone.

### Changed

- **The build smokes the published image, not just a development server.** Version 1.31.0 made the
  pipeline boot the application before publishing, after 1.29.0 shipped a page that threw on every
  request with the whole suite green. That check ran against a development server; it now also runs
  against the actual image that gets pushed, which is the artefact a household installs.

## [1.31.0] - 2026-09-04

No migration. Ten additions, twenty-five fixes, and one new gate in the build.

The additions answer questions the app already invited but never answered: why is this number what
it is, how much is this filtered list, what do we pay every month, and did that statement actually
balance. The fixes are the rule engine, which had never been reviewed before now.

### Added

- **Every reported number links to the rows behind it.** Category and merchant names on Reports and
  the dashboard now open the transaction list, carrying that card's own date range and person
  filter. The tax-year rows produce the exact list needed for filing, which the CSV export cannot.
  Transactions rows gain "Show all from this merchant".
- **A total on every filtered view.** The Transactions footer reads "127 transactions · $4,812.30
  out · $612.00 in". Two figures rather than one net, because on a credit card your payment to the
  card is money in and a single net would hide it. This also answers "what did we spend on this
  account" with no new report: filter by account, read the total.
- **Find a transaction by its amount.** Type an amount into the search box and it finds it. No new
  control; the box just learned to recognise money. The CSV export understands it too.
- **Income by source.** A card on Reports splitting money in the way spending has always been split
  — salary, CCB, GST credit, interest, side income. That split has been in the database since the
  first import and has never been visible. It is also the honest denominator behind the savings rate
  the dashboard shows.
- **Same period last year.** Two columns on the category breakdown: last year's figure and the
  change. Hidden when the earlier window has no rows at all, rather than printing a zero that reads
  like a real comparison.
- **Recurring charges.** A card showing which merchants charge on a regular monthly or yearly
  rhythm, what you last paid, and whether an item or rule already covers it, with a Track button for
  the ones that do not. A rhythm is not a subscription — a once-a-month shop or a bill that varies
  looks the same from here — so every row shows its own evidence and the app never claims otherwise.
  Nothing is stored; it reads charges you already have.
- **Six months of spent-versus-limit on each budget card**, inside the section that already expands.
  A limit on its own is a number with nothing to compare it to.
- **After an import, whether the statement balance agreed.** When the closing balance disagrees with
  what was imported, the summary says so and names the dates to check. Accounts that cannot be
  reconciled say nothing at all rather than implying they were checked. Each History row gains
  "View rows".
- **Which devices are signed in as me.** Settings lists your own sessions — device, last seen, this
  device — with a per-row Sign out. Previously the only option was signing out everywhere,
  including the device in your hand.
- **Quick add gets a Note field**, and the help page stops describing a form that no longer exists.

### Fixed

- **"Delete rule and clear from transactions" stranded rows.** For a rule matching on "contains", it
  previewed one number, cleared that many, and left every other matched row still flagged a
  transfer — invisible to every report and budget — with the rule gone. "Affects" and "Apply now"
  under-reported the same way.
- **A rename rule and a loan label fought over the same row**, so a transaction could read
  differently on different days depending on which ran last. An explicit link on a row now beats a
  pattern rule, decided in one place.
- **A rule saved with no category was accepted silently** and then blocked every other rule for that
  merchant, so the merchant stopped being categorised by anything with no error shown.
- **Importing a rule pack was not all-or-nothing**, so a bad entry could leave your rules in a state
  nobody chose, and the preview could disagree with what apply actually did.
- **Exported rule packs recorded disabled rules as live**, so an export could not be re-imported to
  the state it came from.
- **A bulk rename took 2.3x longer than it needed to**, running one full pass over the table per
  rule.
- A pack with one unrecognised entry no longer refuses the whole file; it skips and names what it
  skipped. A link on the warranty page pointed at a parameter the transactions page does not read,
  so it silently showed everything. Plus nine further rule-engine fixes and the eight items deferred
  from v1.30.0.

### Changed

- **Anomaly alerts now go to admins only.** An unusual or duplicate charge names another member's
  merchant and amount, and previously reached every member including children. The warning is worth
  keeping whole, so the audience narrowed rather than the figures.
- **The build now boots the application and requests every route before an image is published.**
  Nothing in the pipeline had ever started the app: v1.29.0 shipped a page that threw on every
  request with the whole test suite green. 87 checks now cover every page and route, in both
  signed-in and signed-out states.

## [1.30.0] - 2026-09-03

No migration. Ten fixes from a full review of the application: three that decide who can see
whose money, five that made a number wrong or a page hard to use, and two on the update and
notification machinery. Nothing was saved, changed or lost by any of the defects below, and no
setting needs revisiting after the upgrade.

### Security

- **A household member set to "self" could read anyone's transactions.** Opening a category from
  the budgets page calls a server action, and that action checked only that you were signed in.
  Anyone able to reach it could ask for the whole household's transactions in a category, or for
  one named person's, and get merchant, date and amount back. Server actions are reachable on their
  own, so the budgets page's own careful scoping was never protecting this. The drill-down is now
  narrowed by the viewer who asked, and a self-scoped member asking for somebody else gets an empty
  list rather than their own spending relabelled under another person's name.
- **Notifications pushed household figures to members who cannot see them on screen.** A child's
  account set to "self" sees only their own money everywhere in the app, but budget alerts, the
  pace alert, the weekly digest and the monthly digest were all built from household totals and
  sent to them by email or Telegram — category names, amounts and limits. Savings alerts leaked the
  household's pooled net and target the same way. Each of those now uses the recipient's own scope,
  or is left out where there is no personal equivalent. Alerts about a member's own budgets are
  unchanged, and the shared family channel still receives the household figures it always did.
- **Four warranty actions did not check the viewer.** Re-running receipt scanning, deleting a loan
  rule, removing an instalment and marking one paid resolved their target row without asking whose
  it was.

### Fixed

- **An archived parent category hid its live children.** Archiving a parent removed the whole group
  from the budgets page and from the spend history, so live child categories underneath it vanished
  along with money that had actually been spent. Parents and children are now kept whenever they
  carry spending or a budget, archived or not.
- **Loan principal counted as spending in some totals and not others.** The rule for what counts as
  spend existed in six modules and had drifted between them, so the same month could report
  different figures on different pages. There is now one definition and every total reads it.
- **A scheduled notification check could leave its guard stuck.** If the dormancy check threw, the
  tick flag was never reset and scheduled notifications stopped until a restart.
- **"Check now" reported an update without showing it, and "Update now" could fire repeatedly.**
  The card said "Up to date" even when the check had just found a new version, until the page was
  reloaded by hand; and the Update now button stayed live after a request, so every further click
  sent another update trigger. The card now updates from the check itself, and once an update has
  been requested the buttons are replaced by a note saying what is happening. A repeat request for
  the same version is refused by the server, so a stale tab cannot trigger a second one.

### Changed

- **The transactions filters no longer crowd a phone.** Six rows of controls sat above the
  transactions at every screen width, pushing the data most of a screen down. Below tablet width a
  row now appears only when the Filters panel is open or that row's own filter is set — so arriving
  from an import audit link still shows the filter you arrived with, and still lets you clear it.

## [1.29.1] - 2026-09-01

No migration. One fix, for a page v1.29.0 broke.

### Fixed

- **The notification settings page would not load on v1.29.0.** The new tabs check the `?tab=`
  value in the address before rendering, and that check was written in the same file as the page's
  interactive parts. Next replaces everything in such a file with a placeholder when the server
  asks for it, so the page called a placeholder instead of the check and stopped with "Something
  went wrong on this page". The check now lives in a plain file both halves can use. Nothing was
  saved, changed or lost while the page was failing — it never got as far as reading anything.
- **Added a guard so a page cannot break this way again.** Both the type checker and all 5,600
  tests passed on the broken version, because neither draws the boundary between server and
  browser that Next does. The build now refuses a page that reaches across it for anything other
  than a component.

## [1.29.0] - 2026-09-01

No migration. Notification settings move behind four tabs, and the cash runway figure on the
dashboard stops being flattering.

### Changed

- **Notification settings is four tabs instead of one long scroll.** Email, Telegram, Events and
  Deliveries. Everything about email is on the Email tab and everything about Telegram is on the
  Telegram tab — personal and family settings for a medium now sit together, rather than the family
  ones living in a separate card near the bottom of the page. Each tab is a real address
  (`?tab=telegram`), so one can be bookmarked, linked to, and reached with the back button.
- **The outbound email form is roughly half as tall.** Server and port, username and password, and
  from address and from name are paired across two columns; the port field is no longer a
  three-character box stretched across the full width of the card. On a phone they still stack one
  per row.

### Fixed

- **Cash runway was overstated on any household with less than six months of history.** The average
  monthly spend behind it was divided by six whether or not there were six months of data to
  divide, so every month before your first import counted as a month you spent nothing. Three
  months of real history produced a runway roughly twice as long as the truth. The average is now
  taken over the months you actually have, and the tile states how many that is. A genuinely quiet
  month in the middle of your history still counts — only the empty run before your first
  transaction is left out.

## [1.28.0] - 2026-09-01

One migration (0021): notification channels gain a scope, so a household can have shared channels
alongside personal ones. Every channel you already have becomes a personal one; nothing you receive
today changes until an admin sets a family channel up.

### Added

- **A family Telegram and a family email, shared by the household.** Until now a channel belonged
  to one person, so a household running its bot in a group chat had no way to add a second
  destination — and if two people pointed their own channels at the same group, the group got two
  of everything. There is now exactly one family channel per medium, set by an admin, and the
  database will not accept a second.
- **Choose which notifications go to the family channel.** Per event, per channel. An event routed
  there is sent to the family channel **instead of** to each person individually, so the group gets
  one message and nobody gets a duplicate.
- **The family digest names who spent what.** Household total, each member's own spend, and the
  money nobody has attributed yet — which is usually the line worth chasing. Personal digests are
  unchanged.

### Security

- **Sign-ins, password changes and MFA changes can never be sent to a family channel**, along with
  backup, restore, sync and update notices. A group chat is the wrong place for a security alert.
  These events are not merely left unchecked — they are refused when routing is saved, refused
  again when a notification is queued, and refused a third time before a queued message is sent, so
  a hand-edited database cannot put one in a group either.
- **A member's own privacy setting cannot change what the family digest says.** The digest is one
  message about the household rather than a per-person render, so whoever's schedule happens to
  fire first cannot decide what everyone else reads.

### Fixed

- **A household with two people on different digest days would have received two family digests a
  week.** The family digest is now keyed to the calendar week rather than to whoever's schedule
  produced it.
- **A budget alert about one person could have silenced the same alert about another.** Budget
  threshold and pace alerts identify their subject by scope, not by person, so two members crossing
  the same threshold could collapse into a single message. Personal alerts are now never routable
  to a shared channel, whatever is switched on.

## [1.27.0] - 2026-09-01

One migration (0020): seeds a "Bill" item type. If you already made your own Bill type, yours is
left exactly as it is — name, casing and kind untouched.

### Added

- **Bills are discoverable.** The bill schedule has been complete since v1.12.0, but no "Bill" item
  type was ever seeded, so the only way to reach it was to already know it existed and create the
  type by hand. Every other kind — Laptop, Appliance, Subscription, Contract, Loan — has always
  arrived ready to use.
- **Prune redundant rules in one action.** The redundant filter now explains itself where you can
  see it and offers **Delete these N**, and each row names the rule that already covers it.

### Fixed

- **Filing a transaction against a loan no longer teaches a rule.** Assigning one reimbursement to
  a loan quietly created an exact merchant rule, so the next purchase from that shop was flagged a
  transfer forever. A transfer rule belongs to a merchant that is always a transfer — a payroll
  deposit, a card payment. A loan payment is identified by the loan it is linked to, and the shop is
  incidental. The transaction is still kept out of spending; nothing is learned from it.
- **Redundant-rule detection had gone blind to whole-word rules.** It only ever looked for an exact
  rule covered by a *contains* rule, so once whole-word matching arrived in v1.25.0 — and became the
  default for preset brands — most genuine overlaps stopped being reported. It now asks the real
  matcher, and refuses to flag a pair it cannot prove: `contains MART` matches WALMART where
  `word MART` does not, and calling those redundant would have invited you to delete a working rule.
- **A budget row with carried-over money no longer breaks the column alignment.** The carried note
  was laid out among the controls, so on that one row the amount box shifted and **Roll over
  unspent** dropped to its own line. Notes now sit below the controls and cannot move them.

## [1.26.0] - 2026-09-01

One migration (0019): one nullable column on imports, recording when you last checked what the
rules did to it. Imports that already exist are marked as checked, so upgrading does not greet you
with a pile of old work.

### Added

- **See what the rules did to an import.** Rules categorize on import and those transactions never
  appear in Needs review — they are treated as settled, so until now there was no screen anywhere
  that showed them. After an import you are offered the list, and the dashboard keeps a card for any
  import nobody has looked at. Neither blocks anything: the card disappears on its own as you work
  through an import, and vanishes entirely when there is nothing to check.
- **Group the transaction list by category.** One row per category with its count and its total,
  biggest first, so you can look at everything the rules called Groceries in one go instead of
  scrolling past it by date. Totals are split-aware — a split transaction lands in each of its
  parts' categories at each part's own amount, never counted twice.
- **Confirm or recategorize a whole group at once.** Both act on every transaction in the group,
  not only the ones on screen, and both say how many before they write.
- **Sort by date, amount or category**, either direction, and **filter by how a category was
  decided** — by a rule, by a guess, or by hand.

### Fixed

- **You can see what a renamed transaction was actually called.** A row reading `Amazon` gave no way
  to tell a correct rename from a wrong one, since the bank text sat in a hover tooltip that does not
  exist on a phone. The badge on the row is now a button: it opens the bank text, names the rule
  responsible, and offers to rename just that one, or to edit or delete the rule. The review screen
  shows the original outright, and **Show bank text** reveals every one at once for scanning a fresh
  import.

## [1.25.0] - 2026-09-01

One migration (0018): one nullable column on merchant rules recording which preset-pack entry a
rule descends from. Existing rules are backfilled from what they already carry; nothing you wrote
is touched.

### Added

- **Whole-word rule matching.** A new match type sits between "exact" and "contains": `IGA` now
  matches `IGA MARCHE` but never `MICHIGAN`. The old two types could only be safe by being narrow
  — short brand names had to be pinned to the exact statement text and missed every variation.
- **The preset pack covers 297 merchants, up from 190.** 107 additions across gas, groceries,
  coffee, utilities, internet, transit and shopping, each one a brand established from a company's
  own banner list rather than guessed from a statement. Brands that could not be verified were left
  out, and real brands whose names are ordinary words — `ROOTS`, `GARAGE`, `THE BRICK`,
  `ON THE RUN` — were left out too, because a rule that fires wrongly is worse than one that never
  fires.
- **Filter the review queue by what it knows.** Rows the app guessed and rows it had no idea about
  are different jobs; **Suggested** and **Not categorized** now separate them.
- **Bulk assign to loan, and bulk note.** Both alongside the bulk actions already there, sharing one
  action list rather than being bolted on beside it.

### Fixed

- **Three preset rules were matching the wrong things.** `METRO` also matched **METROLINX**, so GO
  Transit fares were filed as Groceries. `PRESTO` matched **PRESTON**, a place and a surname.
  `SHELL` matched **SHELLEY** — a given name, so an e-transfer to a person could be filed as gas.
  All three are whole-word now, and a new check makes the whole class of mistake impossible to
  reintroduce: no two pack rules with different outcomes may match each other's text. It caught a
  fourth collision in this release's own additions before they shipped.
- **The debt chart put payments in the month you imported them, not the month you paid them.** A
  statement imported late shifted its payments into the wrong month. The payoff-date projection had
  the same fault, which made a catch-up import look like one enormous month of payments followed by
  two empty ones.
- **A successful restore could be reported as FAILED.** Counting receipt rows for the summary
  happened inside the commit's own error handling, so if that one read failed, a restore that had
  fully succeeded was recorded as failed, its working directory renamed, and the operator handed
  recovery text telling them to roll the database back. The count is now isolated from the commit,
  which is what the surrounding code already promised.
- **Editing a preset rule's pattern made the next pack update offer the original back.** Saving a
  pack rule under your own pattern creates a separate rule, and deleting the pack's row — which the
  form tells you to do — discarded the only record of where it came from. Rules now remember which
  pack entry they descend from, and an update reports them as *not added back* instead of quietly
  restoring a rule you had replaced.

### Changed

- **The review queue, the scope switcher and the transfers filter are one control now.** Three
  independent implementations of "a row of pills where one is active" became one, so the transfers
  filter picks up the segmented look the other two already had, and all three gained a keyboard
  landmark and a full-size touch target.
- **Deleting a rule that categorized nothing no longer warns like it will.** With nothing to clear,
  the dialog says so in one line and offers the ordinary delete instead of three paragraphs of
  consequence and a red button. The "other rules are not re-run" note is now written as the
  conditional it always was — it only ever applied when a second rule also matched.

## [1.24.0] - 2026-09-01

No migration.

### Added

- **Delete a rule, and clear what it did.** Deleting a merchant rule used to stop it matching new
  imports while leaving every transaction it had already changed exactly as it left them — so a
  rule you regretted stayed applied forever. The rule menu now offers both: **Delete rule** on its
  own, or **Delete and clear**, which returns those transactions to Needs review. Optionally for a
  date range, so a rule that was wrong last spring can be undone there and left alone since. Both
  open a dialog that says what will happen and states plainly that it cannot be undone — nothing
  records a transaction's category from before a rule touched it, so no version of this can put
  one back.
- **A date range on Re-run rules.** Running rules was all-or-nothing across your whole history.
  The dialog now takes a range, and says how many transactions it will look at and roughly how
  many would actually change before you commit to it.
- **Transfers filter: All, Transfers only, No transfers.** The old checkbox could only hide
  transfers, and it sat behind the Filters disclosure — so a transaction wrongly marked a transfer
  left the review queue and the transaction list at the same moment, with nothing on either screen
  able to bring it back. The three-state control sits above the table, always visible, and
  **Transfers only** is the route to a row you need to un-flag. Existing `?transfers=0` links keep
  working and keep their meaning.

### Changed

- **The review queue says "Needs review".** It shares a page with Transactions, and the header
  said "Transactions" in both, which made the review filter look like it had not applied.
- **Deleting a rename rule now explains itself.** It already put every renamed transaction back to
  the text from your bank; the dialog now says so, and says it applies to all of them rather than
  offering a date range. Bounding a rename revert would leave the rest carrying a name whose rule
  no longer exists, which the next rules pass clears anyway.
- **Every rule confirmation is the same dialog.** The Re-run rules preview was the last panel that
  unfolded inside the card while the rest of the app dims the page behind it.

### Fixed

- **Two tests were dated, not broken.** A budget-suggestions suite pinned to a literal month
  started failing every case the morning the calendar rolled past it, and the loan end-to-end test
  stamped its loan payments from the wall clock while asserting a fixed month's debt figure. Both
  now derive their months from the clock they are given. No application behaviour changed — but
  `debtOverTime` buckets payments by `created_at` rather than the transaction date, which is worth
  revisiting on its own.

## [1.23.1] - 2026-08-31

No migration.

### Fixed

- **The preset pack's confirmations open the same dialog as everything else.** Installing, removing
  and reviewing an update — and deleting rules in bulk — used to unfold inside the card while every
  other "read this, then confirm" step in the app dims the page behind it. Same words, same counts,
  consistent shell.

## [1.23.0] - 2026-08-31

One migration (0017): three nullable columns on merchant rules recording which preset pack
installed a rule. Nothing existing changes; rules you wrote stay unmarked.

### Added

- **Install the preset rules from inside the app.** Settings → Merchant rules now carries the
  Canadian pack — no downloading a file. It tells you what it will do before it writes anything:
  how many rules, that the name cleanups apply to your existing transactions immediately while the
  categorizations wait for **Re-run rules**, that conflicts keep your own rules, and which two of
  its rules are the likeliest to be wrong for you.
- **The rules table says which rules came from a pack**, with a filter for them, so your own work
  is never mixed up with the preset. Remove them all in one action — which tells you how many
  transactions get their original names back — or delete and disable them one at a time as before.
- **You are told when a newer preset pack ships**, on the rules page, in the Settings Updates card
  and in your notification digest. Nothing is ever applied on its own: you read a list of what was
  added, changed and dropped, then choose. A preset rule you have edited is left alone, and one you
  disabled stays disabled.

### Changed

- Importing a rule pack no longer marks a rule as coming from that pack when it kept yours instead
  — so removing a pack can never delete something you wrote.

One migration (0017): three nullable columns on `merchant_rules` (`pack_source`, `pack_version`,
`installed_at`).

### Added

- **The Canadian merchant pack installs from inside the app.** Settings → Merchant rules has an
  Install button (a disclaimer states the rule count, that renames apply immediately while
  category rules need Re-run rules, that conflicts always keep your own rules, and that FORTIS/ATCO
  are its documented likely-miscategorisations) and a Remove all button that deletes exactly what
  it installed and reports how many transactions revert. The rules table marks a preset rule with
  a badge and a filter chip; editing one by hand makes it yours from that point on.
- **Version-aware, never auto-applied.** When a newer pack version ships, Settings shows an update
  available line (Updates card and Merchant rules) and a one-time notification -- never a silent
  recategorization. Applying an update always shows a diff (added/changed/removed) first, leaves
  an edited rule alone, and keeps a disabled rule disabled.

## [1.22.0] - 2026-08-31

No migration.

### Added

- **A Canadian merchant rules pack**, importable from Settings → Merchant rules. 190 rules: 174
  categorizations for merchants that sell one kind of thing — fuel, coffee, groceries, a phone
  plan, a hydro bill, a transit fare — and 16 name cleanups for the big retailers. Every category
  it names is one you already have, so importing creates nothing new. The multi-category stores get
  a tidier name and deliberately no category, because how a household splits a warehouse-club trip
  is not something a pack can know.
- **Rule packs can carry merchant renames.** Importing applies them to transactions you already
  have. Exporting them is off by default and shows you the exact text first — a rename is
  something you typed, and it often names a person.

### Changed

- **The rules export preview shows what a rename would say**, not just which merchant it matches,
  so nothing leaves without being read first.

## [1.21.0] - 2026-08-31

One migration (0016), which tidies merchant rules — see Fixed. It merges rules that differ only
in letter case, keeping the one with the most use and recording what it dropped.

### Added

- **Merchant rules have their own page**, at Settings → Merchant rules. Search, filter by kind,
  paging, and multi-select, because a list that grows every time you confirm a category is a
  dataset, not a setting. Deleting rename rules in bulk tells you how many *transactions* change,
  not how many rules.
- **A rule can be disabled instead of deleted**, and re-run over transactions you already have —
  per rule, or all of them at once. Both show what they will change before they change it, and
  neither can overwrite a category you set by hand.
- **Rules that do nothing are findable.** The page shows how many transactions each rule affects
  right now, and flags an exact rule that a broader one already covers.
- **Budgets picks a scope.** Pills at the top choose household or a person, so the page is one
  grid instead of one per person. The totals stay visible whichever you pick.
- **A loan whose balance drifted can be recomputed** from its own payments, from the loan's page.

### Changed

- **The cashflow chart is two charts.** Income and spend with net on one axis, cumulative saved
  below on its own — the old card carried five series on two axes with three of them the same
  colour. It no longer plots months from before you had any transactions, and no longer draws a
  target line when no target is set.

### Fixed

- **Lending money out is no longer counted as spending it.** It was the largest merchant, the
  whole uncategorized bar, and the reason income minus spend did not equal net. Money moving as
  loan principal converts cash into something owed rather than being consumed. Repaying a debt you
  owe is still spending — a car payment is a real monthly expense.
- **A loan's balance no longer depends on the order you linked its payments.** Linking a repayment
  before the payment that justified it silently discarded the difference, permanently and with no
  warning. Payments now replay in the order they actually happened.
- **A transaction assigned to a loan says so** — "Loan to …" or "Repayment from …" — and reverts
  if you unassign it.
- **A parent category's own spending has a row.** A category could show $628 while its
  sub-categories showed $183, with the difference counted but never displayed.
- **A category chip includes the category's children.** Clicking Health hid everything filed under
  Pharmacy while the Health budget counted it.
- **A split transaction appears when you filter by the category you split it into.** It counted
  toward that budget already; it just never showed in the list.
- **Renaming a merchant now groups it in Top merchants**, so one shop across five store numbers is
  one row. Previously the rule fixed the transactions list and nothing else.
- **A rule typed in lowercase is no longer silently dead.** Patterns are stored the way merchants
  are, so a rule matches what you meant.
- **Net worth stops claiming a figure it cannot support.** With account balances missing, neither
  the amount nor its sign is established, so it says it is partial and points at what to fill in.
  Money lent out now counts as an asset.
- **Spent, Money in and Net agree on the dashboard.** Spent counted only categorized transactions
  while Net counted everything, so the three tiles contradicted each other. Uncategorized spending
  is now called out separately, with a link to the review queue.
- **Cash runway explains itself.** It said there was no spending history on a page full of
  spending; it needs one complete month, and now says so.

## [1.20.0] - 2026-08-30

No migration. Nothing changed about what is stored.

### Added

- **The dashboard charts savings, not just income against spend.** The same chart the reports page
  draws, on the page you land on.
- **Needs review can attribute a transaction to a person**, without opening it on the transactions
  page first.

### Changed

- **One card renders a transaction everywhere it appears** — in the review queue and on a phone.
  There used to be two, which is why a split transaction showed a "Split · N parts" badge in one
  place and a bare category picker in the other, and why every control added to one had to be
  remembered into the other.
- **Every row editor is the same dialog.** Note, rename, assign to loan and apply-to-all used to
  open as panels wedged between two rows, shoving the rest of the table down the page, while split
  opened as a proper dialog over it. All five are now that dialog.
- **A transaction card is three lines instead of five.** The row menu moved up beside the amount —
  it used to sit after the controls and land alone on a trailing line holding nothing else — labels
  sit beside their fields rather than above, and the controls wrap on a narrow screen instead of
  stretching.
- **Creating something is behind a button, on every page that creates something.** Goal creation
  moved to its own page the way adding an item on Contracts & Coverage already worked, and the five
  Settings forms that were always open — add an account, add a type, new category, save rule, add a
  user — now fold away until asked for.
- **Search says what it searches.** The redundant label is gone, the placeholder names the fields it
  looks at, and the filter button sits on the same line at the same height.
- **Settings groups its categories the way Budgets does**, by parent, foldable.
- **One implementation each of the days-remaining pill, the empty state and the progress bar.** They
  had three, seven and two respectively. Nothing about them looks different; there is now one place
  to change each.
- **An empty state offers something to do.** Seven of them said only that there was nothing there.

### Fixed

- **A transaction assigned to a loan leaves the review queue.** It stayed, with no way to clear it
  short of marking it a transfer, which it is not.
- **A category chip keeps the filters you already set**, review included. It used to drop them.
- **Two buttons in a page header sit side by side** instead of stacked with dead space beside them.
- **A note is visible on the row that has one.** Adding a note left no trace, so the only way to
  find one was to open rows until it turned up. The indicator is also the way to open it again.
- **Labels stop colliding on a phone** on the budgets and transactions pages.

## [1.19.0] - 2026-08-30

No migration. Every page changed how it looks; nothing changed what it stores.

### Changed

- **The whole app is built from one set of components now.** One card, one progress bar, one pill,
  one list row, one section header, one icon set — so a budget, a goal, an account and a loan are
  the same object wherever you meet them, instead of each page having invented its own. Cards lost
  their drop shadow and tightened their padding, which is most of the empty space the app used to
  waste.
- **Budgets is a grid of cards at every size.** One card per category: how much is spent, how much
  was budgeted, a bar, and whether you are under or over. Open a card for its sub-categories, open a
  sub-category for the transactions behind it — the first time the app has shown *why* a category
  is over without leaving the page. Setting limits moves behind **Edit limits**, so the page reads
  cleanly and still fills in fast once a month. Goals now use the same card.
- **Transactions groups by day.** Each day gets a heading, with money in, money out and net for what
  you are looking at across the top. Categories became chips you tap instead of a dropdown — they
  wrap rather than scroll sideways, and picking one keeps every other filter you had set.
- **The review queue can be finished.** It shows `4 of 12 confirmed`, gives every guessed row a
  confirm button, and adds **Accept all suggestions** for when the categorizer got them all right.
  A row with no category cannot be confirmed.
- **Dashboard tiles say which way things moved** — `+2.4% vs last month`, coloured by whether that
  is good news, so a rise in spending is never green. Anything with a deadline shows the days left,
  amber inside a week.
- **Every page header lines up.** The month navigation and the person pills were centred under the
  title, and being different widths, neither edge matched. Both now share one edge.
- **Quick add is a button, not a card** — on the dashboard as well as on Transactions.
- **Settings → Accounts is a card per account.** Its table needed nine columns and a minimum width
  wider than the page, so it scrolled sideways on every screen. Contracts & Coverage keeps its
  table on purpose: it is sorted by what expires soonest, and that is a column you scan.

## [1.18.0] - 2026-08-30

No migration this time — 1.17.0 had one, this one changes nothing in the database.

### Changed

- **Budgets opens as a handful of groups, not forty rows.** Each parent category is now a group you
  can fold open: closed, its header still carries the limit, what has been spent, what is left and
  the bar, so folding hides the detail and never the answer. Everything starts closed, so the page
  has the same shape every visit, and a group that is over its limit says so while still closed.
  There is an Expand all in each section, and what you leave open is remembered in your own browser.
  Household and Personal do not fold — they are the two halves of the page.
- **A parent limit now says when its children have outgrown it.** Set Housing to $2,000 and let the
  categories under it add up to $2,400, and the group tells you: *Children add up to $2,400 — $400
  over Housing's limit*, with a button to raise Housing to $2,400 and one to undo. Nothing is
  refused. Blocking the edit would mean moving $200 from one child to another only works in one
  order, and lowering a parent below its children would have to be refused too — which makes a
  parent almost uneditable. The number was always allowed; now it is visible. A parent whose
  children add up to *less* than its limit is left alone, because that is an ordinary choice.
- **The month is stated once.** The header carried three copies of it — a label above the greeting,
  the month in the navigation, and a separate date box beside it, two of them clickable. Now the
  month in the navigation is the thing you click, and the arrows read *Jul* and *Sep* instead of
  *2026-07* and *2026-09*.
- **A month with nothing budgeted says so.** The Budgets header used to read *spent $0.00 of $0.00
  budgeted · $0.00 total spent*. It now says there are no budgets set for that month and points at
  what to do about it.

## [1.17.0] - 2026-08-30

**This release has a migration (0015).** It is additive — one new table, `savings_targets` — and
nothing existing is reshaped or rewritten. Back up first anyway if that is your habit; the update
scripts do it for you.

### Added

- **A monthly savings target.** Set it on Budgets, beside the month: either a **percent of what you
  earn** — which self-adjusts, so a thin month does not read as a failure — or a **fixed amount**.
  "Copy previous month" carries it forward with the budgets. Saving is measured as **income minus
  spending, with transfers excluded**, which is what the reports have always computed.
  Moving money into a savings account does not raise the figure and is not meant to: income minus
  spending already counts every dollar you did not spend, including the ones still sitting in
  chequing. A transfer relocates money; it does not create any. The dashboard tile still shows how
  much of the month you moved into savings, as information, because that is the question everyone
  asks first.
  If your savings account is one the app imports, this all works whether or not you flag the
  transfer — the two sides cancel. Flag it (row menu → *Mark as transfer*, once per description,
  and it learns the rule) when the money leaves for a bank the app does not know about, or the
  transfer reads as spending.
- **Three alerts for it**, in Settings → Notifications like every other: **you hit this month's
  target**, **on pace to miss it** (pro-rated, and never before the 7th — a three-day sample says
  nothing about a month), and **last month against target**, which carries the streak. A month with
  no target set sends nothing at all.
- **A savings line on Reports.** The cash-flow card keeps its income and spend bars and gains a net
  line, a running total of what you have kept across the range, and your target drawn across it as
  a dashed line. A month with no target simply has no segment. The summary adds "target met in 4 of
  6 months".
- **A cash runway tile** on the dashboard: liquid balances divided by your recent average monthly
  spend — "4.2 months covered" — with a caveat shown when an account has no balance on file.
- **Save an import mapping without importing first.** When a preview comes back wrong you can
  correct the mapping and now press **Save as a new profile** (on a built-in) or **Update
  <profile>** (on one of your own). The corrected profile is remembered for that account. This
  already happened silently on a successful import, which was no help at all for the case that
  matters — a file that reports nothing but errors can never be committed, so the one mapping you
  most need to keep was the one being thrown away. A built-in profile is never overwritten; saving
  one forks it.

### Changed

- **The dashboard follows a month.** Previous / next, or jump to any month or year. Budgets, the
  spent/earned/net tiles, top merchants and the savings tile all move with it; the twelve-month
  chart, net worth, goals, loans and the rest stay pinned to today and now say so. Safe to spend is
  hidden for a past month, where the question has no meaning.
- **Budgets and the dashboard share one month control**, instead of Budgets having a pair of bare
  links and the dashboard having nothing.

## [1.16.0] - 2026-08-30

No migration. Nothing in the database changes shape — the new Linked transactions card reads two
tables that already existed and are already indexed.

### Added

- **An item page now shows the transactions linked to it.** Open a loan, a warranty or a contract
  and there is a **Linked transactions** card listing every transaction applied to it: date,
  merchant, account, the amount, how much of it went to this item, and whether the link was made by
  a payment rule or by hand. Each row unlinks from its own menu. Until now the page told you
  "Payments linked: 2" and made you go and find them; a loan showing a $0.00 balance gave you no way
  to see what had cleared it.

### Changed

- **Phone cards read as a labelled list instead of a spec sheet.** The first line of every card was
  printing its own column name against the value — `CATEGORYHousing`, `DESCRIPTIONpayroll deposit` —
  because the headline cell rendered its label inline. The headline now shows the value alone; the
  remaining labels are quieter and sentence-cased; each row is separated by a hairline instead of a
  gap of dead space; a dropdown or a number input sits full width under its own label rather than
  hanging off the right edge; a progress bar spans the card; and the row menu is a bordered button
  instead of three grey dots floating in whitespace.
- **A date or an account name reads as a caption** under the merchant, rather than claiming a
  labelled row of its own. On Transactions the account is back on the phone — 1.15.0 hid it
  outright.
- **Quick add folds away on the dashboard too**, matching Transactions. Content is always visible;
  a form that creates something sits behind a button. The same now applies to the **Add rule** form
  on a loan's Payment matching card and the **Add receipt** picker — the rules and receipts you
  already have stay on the page, only the empty form folds.
- **The review queue is one column.** The page header and filters ran to the full width of a monitor
  while the cards below were capped, so the edges did not line up. Everything now shares one measure.
- **Contracts & Coverage stops scrolling sideways.** Its table asked for 85rem inside a 72rem page,
  so every desktop showed a horizontal scrollbar and hid the last two columns — at any window size,
  even with one row in the table. Vendor moves under the item name (it was empty on every loan and
  every contract), the remaining columns are sized to their content, and the page now uses the wide
  shell that Transactions and Reports already use.
- **"Purchase date" is no longer the wording for a loan.** The shared column reads **Started**, and
  the item's own page names it for what it is: *Purchased* for a warranty, *Lent on* or *Borrowed
  on* for a loan, *Starts* for a contract or a bill.
- **"Term unknown" is now "No end date."** It was never an error — it means no end date was
  recorded, which is the ordinary state of a loan between friends.
- **Empty optional fields stop rendering** on an item page. A loan was printing an em-dash for
  Vendor, Payoff date, Payment and Notes: four dead cells out of ten. The Edit card is still how you
  fill them in.

## [1.15.0] - 2026-08-29

No migration. Nothing in the database changes shape, and nothing about a laptop's layout changes
either — this release is about what the app looks like in a hand.

### Changed

- **Every table reads as a list of cards on a phone.** Below 640px a row stops being a row: the
  header strip disappears, each row becomes a card, and each value prints its own column name
  beside it. Transactions, Budgets, Warranties, Reports, the Settings managers, the dashboard and
  the import history all move at once. On a phone the transactions list used to show a checkbox, a
  date, an account name repeated on every line, and a description cut mid-word — with the amount
  and the category off-screen behind a sideways scroll. The amount now sits beside the merchant on
  the first line of the card, where it is the first thing you see.
  Two deliberate exceptions: the import wizard's column preview and the parsed-rows preview stay
  tables, because they exist to compare columns side by side and a stack destroys that.
- **Quick add folds away on Transactions.** It was roughly 600px of form standing between the top
  of the page and the first transaction. It is now a button that opens the form, closed by default,
  and it is not shown at all while the review filter is on — a triage queue has no business
  offering a create form. The home-screen "Add a transaction" shortcut still opens it directly.
  The dashboard's Quick add card is unchanged.
- **The filter block folds away on a phone** the same way, behind a `Filters` button that says how
  many are active, and opens itself when you arrive with a filter already set. At tablet width and
  up it is always visible, exactly as before.
- **The review queue keeps its cards at every width**, but they no longer stretch to the full width
  of a monitor with the amount marooned at the far right — the list is capped to a reading measure.
  A long merchant name can no longer push the amount onto a line of its own.

### Removed

- **The "uncategorized" badge on review cards.** Every card in a queue defined as "not categorized
  yet" carried it, so it said nothing about the card it was on. The guessed-category badge, which
  differs row to row, stays.

## [1.14.2] - 2026-08-29

No migration. Nothing in the database changes shape.

### Fixed

- **Note… and Assign to new loan… now work while reviewing.** Both menu items opened nothing on
  the review filter in 1.14.1: the editors they open were built into the table and the review list
  is not a table. They are now the same editor in both places.

### Changed

- **One "Assign to loan…" entry instead of one per loan.** Choosing it opens a short form with the
  household's loans listed, plus **New loan…** for one that does not exist yet — the same two paths
  as before, no longer eleven menu items on a row.
- **A transaction assigned to a loan says so on the row**, next to the transfer and renamed badges,
  so the assignment is visible without opening the menu.
- **"Apply to every transaction from this merchant" is available on any row**, not only while
  reviewing. Picking a category on a row still teaches the categorizer either way; this is the
  deliberate step that also writes a rule for future imports.
- **Category lists group children under their parent.** Parents are headings in the dropdown, on
  the phone picker too, and parent rows in Budgets and Settings → Categories carry a light tint —
  so a sub-category is no longer indistinguishable from the category above it.

## [1.14.1] - 2026-08-29

No migration. Nothing in the database changes shape.

### Changed

- **The review queue is a filter on Transactions now, not a second page.** `?review=1` on
  Transactions narrows the list to exactly what `/review` used to show — oldest first, uncategorized
  or an unconfirmed guess, transfers and split rows excluded — and renders it as a card list instead
  of the table. Every feature Transactions has gained since the queue was last touched (splits,
  notes, per-person attribution, loans, renaming) is automatically available while reviewing, because
  it is the same page. The **Review** entry in the menu keeps its label, its icon and its count
  badge; only where it points has changed. The old `/review` address still works — it redirects
  here — so a bookmark, the dashboard's "N transactions need review" callout and the link at the end
  of an import all keep working with no change on your part.
- **Accepting a guess or picking a category still teaches the categorizer while reviewing**, exactly
  as before: the merchant is remembered and future imports arrive already sorted. Outside the
  review filter, picking a category continues to tag only that one row, unchanged from how
  Transactions has always worked.

### Added

- **Every transaction row can be marked (or un-marked) a transfer from its own menu**, not only
  from the bulk toolbar or while reviewing. "Mark as transfer" and "Not a transfer" sit alongside
  Rename…, Note…, Split… and the loan actions on every row, and it learns the same exact rule the
  bulk control and the old review queue already did.

## [1.14.0] - 2026-08-28

**Before updating:** this release adds one column to one table (`warranty_items`). Nothing is
rebuilt and nothing is dropped, but take a backup first anyway: **Settings → Backups → Download
backup now**, or confirm last night's scheduled backup succeeded. Use that, not a file copy — the
database runs in WAL mode, so copying `budget.db` off the NAS while the container is running
silently leaves out your most recent changes; the app's own backup is a consistent snapshot.

**Stop the old container before starting the new one** rather than hot-swapping, so only one
process opens the database during the migration.

**The migration is all-or-nothing.** The one added column commits in a single transaction, so an
interrupted update leaves your v1.13.3 database exactly as it was — start the container again and
it will retry.

**To roll back:** restore the backup you took above, then run the v1.13.3 image.

### Added

- **A loan can now point either way.** Every loan kept its old meaning — a debt the household
  owes — and that stays the default, unchanged. A new **Direction** control on the loan form
  offers a second choice, **Lent out — they owe us**, for money you lent someone: money leaving
  the account now adds to what they owe you, and money coming back takes it off again.
- **A "Who owes us" card on the Dashboard**, listing anyone who owes the household money and
  hiding itself when nobody does. A member who only sees their own records sees it titled **Owed
  to you**, listing only their own loans.
- **A second line on the Reports debt chart**, plotting what the household has lent out
  separately from what it owes, with a legend once a lent loan has a balance.
- **Transactions → row menu → "Assign to new loan…"** creates the loan (name + direction) and
  assigns that row as its first entry, so lending to a friend never needs a detour through
  Warranties & bills.

### Changed

- **Money you have lent out no longer counts toward the household debt total or the debt side of
  net worth.** It stays out of the "What we owe" figure and out of net worth's debt line, because
  money owed to the household is not a debt the household owes. Someone whose
  net worth figure moves after this update is entitled to know why, and this is the one number
  this release changes without being asked.

### Fixed

- **Review page** — the per-row category select and the "apply to all matching + create rule"
  select now carry visible labels ("This transaction only" / "Every <merchant> — N transactions,
  plus future imports") and a hint; duplicated row titles collapse; child categories keep their
  indent in every dropdown.

## [1.13.3] - 2026-08-28

**Before updating:** no tables change; there is no migration. The app is identical to 1.13.2,
whose image was never published because its build failed on a timing-sensitive test.

### Changed

- **Test-only.** One AutoSave test asserted the status slot synchronously after waiting for the
  error message; under CI load the transition's pending flag had not yet cleared, so the build
  failed. The test now waits for the status like its siblings do. No application code changed.

## [1.13.2] - 2026-08-28

**Before updating:** no tables change in this release either; there is no migration. A backup is
optional and only matters as the way back to 1.13.1.

### Fixed

- **Settings → Categories lists each child under its own parent.** The admin table still drew
  categories in creation order and only indented the children, so a child added later (say
  *Kids → Education*, created after *Fees* and its children) appeared indented under the wrong
  parent at the bottom of the list. The table now uses the same grouping every category picker
  has used since 1.8.0: a parent, then its children, archived rows included. Display only —
  nothing about the categories themselves was wrong.

## [1.13.1] - 2026-08-28

**Before updating:** this release changes no tables at all — it is the smallest kind of update
this app has. You do not need a backup for the migration's sake because there is no migration;
take one anyway if it is easy, because it is the only way back to 1.13.0.

### Fixed

- **Settings → Updates tells you what it found.** Pressing **Check now** used to grey the button
  out, settle, and leave the card looking exactly as it did — you had to refresh the page to find
  out whether an update existed. It now updates in place, and when you are already on the newest
  version it says so instead of looking identical to a button that did nothing.
- **An admin can turn a person's sign-in off and back on.** Settings → Users has a new Sign-in
  column. Turning it off leaves the person in every attribution menu — their share of the spending
  still counts — signs them out of every existing session, and takes away their login. An admin's
  own sign-in cannot be turned off; make them a member first. A malformed request is refused
  outright rather than silently treated as "turn it off."
- **A bill shows its schedule on the Contracts & Coverage list.** A bill three weeks overdue used
  to read "Ongoing" on the one page most people navigate to. It now shows the next due date, or an
  overdue count, in the same column.
- **A bill's detail page stops showing three blanks.** Model, Serial number and Price are fields a
  bill can never hold, and the card rendered an em-dash for each of them above the installments.
  They are hidden now — unless the item actually has a value stored, in which case it stays on
  screen rather than being quietly dropped.
- **Warranty detail rows match the edit form's own fields.** Vendor is asked for on every kind's
  form, so it is now always listed on the detail page too — value or a placeholder, never dropped
  by kind the way Model and Serial number are. And a loan with no price typed in no longer shows an
  empty "Price" row sitting beside its own "Original amount" figure.
- **Two more tables hold their width before a long value breaks them.** The merchant-rules table
  in Settings → Rules and the Warranties & bills list were one long pattern or item name away from
  squeezing a button off the edge of the card. Both now reserve the space their columns need.
- **The dashboard's Coming-up card has a limit.** A household several bills behind got a wall of
  rows instead of a card, and an installment missed years ago counted exactly as much as one missed
  last week. It now shows the eight nearest with a "+N more due" link, points you at the Warranties
  & bills page instead of claiming nothing is due when everything unpaid is simply older than that,
  and stops counting anything more than 90 days overdue.
- **The Reports page's "Who spent it" card can actually show it has nothing to show.** The card's
  empty state existed but could never appear, because the underlying figures always included a
  zero placeholder row. It now recognises "every row is zero" as the same thing as "nothing to
  split" and shows the empty state instead of a lone unattributed zero.
- **Import refuses an account it cannot import into, at the preview, however the account id is
  written.** Choosing an asset account — a house, a TFSA — used to preview happily and only fail
  when you pressed commit; a stray "+" in front of the account id could also slip past the
  preview's own refusal. Both now agree with each other and with the final check.
- **An OFX or QFX file no longer shows a column-mapping editor.** Those files carry their own
  columns, so every control in that panel was ignored, and the warning about an unreadable date
  column was about dates that had parsed perfectly.

### Security

- **Re-flagging a transfer can no longer delete somebody else's rule.** Marking a transaction as a
  transfer (or un-marking it) tidies up the opposite rule for that merchant. That tidy-up ran with
  no ownership check at all, so a member could remove a rule an admin had set up. It now refuses
  the whole action and changes nothing, the same way every other rule edit already does.
- **A scheduled digest is skipped rather than sent household-wide.** If a person's account was
  deleted in the same window their weekly or monthly digest fired, that one message was built with
  a household-wide view — even for someone who is only supposed to see their own records. It is now
  not sent at all.
- **A child's Transactions, Dashboard and Goals pages no longer carry the household roster.** The
  names of everyone in the household were being sent to the browser to fill in attribution menus
  and an "Owner" picker that refused every choice but the child's own. Those controls, and the
  names behind them, are gone for that account now.
- **A stale-import notice is skipped, not sent household-wide, when the recipient is gone.** The
  same fix the weekly and monthly digests already got: if a person's account was deleted in the
  same window their stale-import check ran, it used to be treated as an ordinary household member
  instead of being skipped, which could have named an account they are no longer supposed to see.
  It is now not sent at all.

### Changed

- **Screen readers are told when an auto-saving field saved, and that announcement no longer talks
  over the control's own name.** A refused save was announced and a successful one was not, which
  was the wrong way round; the fix for that briefly made a checkbox's accessible name run together
  with the word "Saved" — the announcement now lives beside the control instead of inside its
  label.
- **Field hints stop being read as part of the field's name.** A hint under an input was being
  read as though it were the label, so "Original amount" was announced as "Original amount What you
  borrowed. Used for the payoff bar." every time.
- **Field hints are linked to their control via `aria-describedby` even without an explicit id.**
  Moving the hint out of the label (above) stopped it from being announced as part of the name, but
  the fields that never had an id to attach the description to were left with a hint that is
  visible but not announced as belonging to the control at all. They now generate their own id and
  are described the same way as every field that already had one.
- **Row menus on Transactions name their row unambiguously.** Two identical charges on the same
  statement produced two menu buttons a screen reader could not tell apart; the button now carries
  the row's date and amount too.
- **The Reports page stops describing things that are not on it.** For an account that only sees
  its own records, the page's own explanation used to promise an Export CSV button, a per-person
  split card, and a household net-worth figure that were correctly absent.

## [1.13.0] - 2026-08-27

**Before updating:** this release adds columns to four tables and creates one new table
(`audit_log`). Nothing is rebuilt and nothing is dropped, but take a backup first anyway:
**Settings → Backups → Download backup now**, or confirm last night's scheduled backup
succeeded. Use that, not a file copy — the database runs in WAL mode, so copying `budget.db`
off the NAS while the container is running silently leaves out your most recent changes; the
app's own backup is a consistent snapshot.

**Stop the old container before starting the new one** rather than hot-swapping, so only one
process opens the database during the migration.

**The migration is all-or-nothing.** Every statement and its bookkeeping row commit in a single
transaction, so an interrupted update leaves your v1.12.1 database exactly as it was — start the
container again and it will retry.

**To roll back:** restore the backup you took above, then run the v1.12.1 image.

### Added

- **A "just me" view for kids.** Settings → Users can set any member to **Only their own records**.
  That person then sees only transactions attributed to them, their own budgets, goals and items,
  and their own upcoming bills — no account balances, no net worth, and no household totals
  anywhere. Everyone else's screens are unchanged.
- **People without a login.** Settings → Users can add someone as a person only — no password,
  no sign-in. They appear in every "who was this for?" picker and can never be an admin.
- **A "Needs a look" card on the dashboard**, listing this month's unusual charges, duplicate
  charges and subscriptions that went up. The app has computed these since v1.10.0 and could
  only reach you by Telegram or email until now. The card hides itself when there is nothing to
  say.
- **Quick add.** A one-line form at the top of Transactions and on the dashboard, defaulting to
  the account you used last. The installed app's icon gains an "Add a transaction" shortcut.
- **Notes on a transaction.** "Note…" in the row menu opens a box under that row, and the search
  box now searches notes as well as descriptions.
- **Record payment** on an upcoming bill installment: one button writes the transaction and marks
  the installment paid, in one step.
- **RBC, BMO and CIBC import presets, and OFX/QFX files.** OFX carries the bank's own transaction
  id, so re-importing an overlapping statement matches exactly instead of by fingerprint. These
  three presets are built from each bank's published export layout, and
  have not yet been checked against a real file — tell us if one needs adjusting.
- **Savings and asset accounts.** An asset (a house, a TFSA, an RRSP) holds a balance you type in
  and counts toward net worth; it takes no transactions and no imports. Savings behaves like a
  chequing account but is left out of safe-to-spend.
- **A sinking-fund line on budgets.** Link a bill to a budget category and that row says what it
  is accumulating for: "Accumulating for Property tax — $900 of $1,800 by 2026-06-30".
- **An audit page** at Settings → Audit log, listing every deleted item, deleted receipt and
  undone import with who did it and when.

### Changed

- **Deleting an item or a receipt, and undoing an import, now require you to own it** (or to be an
  admin). Until now any signed-in member could delete anyone's records and nothing recorded who
  did it.
- **Opening another member's item by its address now shows "not found"** instead of the item.
- **Changing a merchant rule someone else created now tells you so** instead of silently
  overwriting it and recording you as its author. Admins can still change any rule.
- **"You haven't imported in a while" now names the account.** Importing one account no longer
  silences the alert for the four you have not touched.

### Fixed

- The people picker on Transactions listed deactivated members while the one on Budgets did not.
  Both now list every active person, whether or not they can sign in.
- **Confirming a two-factor code no longer turns MFA on before checking it.** Finishing setup used
  to enable two-factor and save recovery codes before the code you typed was verified, so a refused
  (wrong or replayed) code could still leave the account switched on with zero recovery codes. The
  code is now verified and consumed first; nothing is enabled or stored unless it checks out.

## [1.12.1] - 2026-08-27

**Before updating:** this release adds one new piece of information to each of two existing tables
and does not rebuild either of them, so it is a much smaller step than 1.12.0 was. Take a backup
anyway — **Settings → Backups → Download backup now**, or confirm last night's scheduled backup
succeeded — because a backup is the only way back to 1.12.0 if you want it.

### Fixed

- **Budgets set on sub-categories are counted again.** If you budget at the child level — Food ›
  Groceries $600, Food › Restaurants $200 — the household summary, the Dashboard tile and
  safe-to-spend all said you had budgeted $0.00. They now add up the limits you actually set. A
  category you archived keeps its limit visible for as long as it still carries spend, instead of
  quietly dropping the limit while the spend kept counting against its parent.
- **One payment can no longer pay a bill and a loan at the same time.** Assigning a transaction to a
  loan by hand now checks whether it has already marked a bill installment paid, and refuses. The
  automatic rules always checked; the manual button did not.
- **Un-marking a bill installment sticks.** The app used to forget that the transaction had ever been
  used, so the next time anything re-ran the matcher — even just picking the same category again —
  the installment was silently marked paid all over again. Removing an installment that has a payment
  recorded against it is refused too; un-mark it first.
- **A bill payment marks the right installment.** A matched payment now marks the installment whose
  due date is nearest the payment's own date, within 45 days, instead of always the oldest unpaid
  one. One missed mark used to shift the whole schedule by one, permanently. If the nearest-due
  installment has been deliberately un-marked, the matcher declines rather than marking a farther one.
- **Undoing an import no longer leaves the wrong balance behind.** Importing a statement into the
  wrong account and pressing Undo used to delete the transactions but keep the balance that statement
  had written, leaving the account anchored on another account's figure for ever. Undo now removes
  those balances too.
- **A bank's own balance outranks a typed one, as documented.** A balance read from a statement is no
  longer overwritten by a hand-typed correction for the same account and day. This rule was written
  down in three places and implemented in none.
- **A save that fails now says so.** If the app is busy — the nightly backup, a full disk — an
  auto-saving control used to stop spinning and go on showing a value the database never accepted. It
  now says "Could not save — the app may be busy. Try again." and puts the value back.
- **Emptying a budget box no longer deletes the budget.** Selecting the number to retype it and
  getting distracted used to clear that limit for every future month. An empty box is now treated as
  "no change", and there is a small **clear** button in the cell for when you really mean it.
- **Two people editing the same row.** Whoever's change lost used to go on seeing their own value,
  with a tick beside it, until they reloaded. Controls now follow the server.
- **Error and "not found" screens are the app's own.** A server-side failure or a stale bookmark to a
  deleted item used to show the framework's bare error page — no navigation, no theme, no way back.
  Both now render inside the app with a plain sentence, a **Try again** button and a link to the
  Dashboard.
- **Something happens on screen while Reports and Transactions load.** Both show a skeleton
  immediately instead of nothing at all.
- **Bigger tap targets, and the keyboard goes back where it was.** The row ⋯ button and its menu
  items are finger-sized on a phone, the row controls are taller, and choosing a menu item returns
  focus to the button you opened it from instead of dropping it at the top of the page.
- **Deactivate, Reset MFA, Remove and Unassign ask first.** Every other destructive action in the app
  already did.
- **The number pad opens for three more money fields:** adding a transaction, contributing to a goal,
  and a new goal's target amount.
- **Installed on an iPhone home screen, the app stays clear of the notch and the home indicator.**
- **A clean container stop closes the database.** Stopping or restarting the container used to exit
  the instant the signal arrived, without closing SQLite. And a migration that fails at boot now
  prints a framed message naming the problem and the rescue command, instead of a bare stack trace.
- **Picking a category on the Transactions page changes that row and nothing else.** It used to
  create or overwrite a household-wide rule for that merchant, and picking "Uncategorized" deleted
  one, with nothing on screen to say so. The Review page still teaches the categorizer — that is what
  it is for.
- **The New item page points at the Bill kind.** If you have no item type of kind Bill yet, it now
  says where to make one instead of leaving you to guess.

### Security

- **Changing your password signs out every other session.** A captured session cookie used to keep
  working for up to 30 more days after you changed the password because of it.
- **Turning off two-factor authentication asks for your password** and signs out every other session.
  Turning it off, and changing your password, now also send you a notification.
- **Sign-in rate limiting no longer trusts a header the client controls.** Unless `TRUST_PROXY` is
  on, `X-Real-IP` is ignored, and the address recorded on a session and shown in the "New sign-in"
  alert is validated and length-capped.
- **HSTS is sent when the connection really is HTTPS**, and the app warns in its log when it is
  behind an HTTPS proxy with `TRUST_PROXY` left off — the configuration where the session cookie
  silently is not marked Secure.
- **Bulk exports are blocked until a temporary password has been changed.** The transactions export,
  the tax-year export and the backup download now honour the same "finish setting your password" gate
  the pages do.
- **A two-factor code can only be used once.** It used to stay valid for its full ±30-second window
  and could be replayed.
- **`/api/health` no longer tells an unauthenticated caller the exact build version.** It still
  reports it on the 503 responses, where the question is "which build is broken?".
- **INSTALL.md now says plainly what a downloaded backup contains:** the complete household financial
  record plus every password hash. Store it encrypted.

## [1.12.0] - 2026-08-24

**Before updating:** this release rebuilds the `warranty_item_types` table to make room for the
new Bill kind — the first time a Budget Tracker migration has recreated a table holding data you
typed. Take a backup first: **Settings → Backups → Download backup now**, or confirm last
night's scheduled backup succeeded. Use that, not a file copy — the database runs in WAL mode, so
copying `budget.db` off the NAS while the container is running silently leaves out your most
recent changes; the app's own backup is a consistent snapshot.

**Stop the old container before starting the new one** rather than hot-swapping, so only one
process opens the database during the migration.

**The migration is all-or-nothing.** Every statement and its bookkeeping row commit in a single
transaction, so an interrupted update leaves your v1.11.0 database exactly as it was — start the
container again and it will retry.

**To roll back:** restore the backup you took above, then run the v1.11.0 image. A backup made
*by* v1.12.0 will be refused by v1.11.0 as newer (`npm run restore-backup -- --allow-newer`
overrides this on the disaster path only), which is why the backup must be taken *before* you
pull.

**If the app refuses to start** with `Database has N orphaned row(s) after migration`, it has
found a pre-existing broken reference that earlier versions never checked for. Restore your
backup and open an issue — do not delete the database.

### Added

- **Bills with due dates.** A property tax bill is not a monthly or an annual subscription — it
  arrives two to six times a year on dates a municipality picks, and no repeating cycle describes
  that. There is now a fifth kind of item, **Bill**, that carries a list of due dates and amounts
  you type in rather than a billing cycle. Make an item type of kind Bill under Settings → Item
  types, add the item, then enter each due date in the new **Installments** section on the item's
  own page.
- **Reminders before each due date, and a flag on anything that goes past.** Installments coming
  up appear on the Dashboard's **Coming up** card and in the "Something is coming due"
  notification you already have — no new switch to find and nothing new to turn on. An overdue
  installment stays visible until you mark it paid, and it reminds you once a month rather than
  every day.
- **Marking an installment paid.** Each row has a **Mark paid** button, and an **Unmark** if you
  press it by mistake. If you add a payment-matching rule to the bill — the same merchant rules
  loans already use — the transaction that pays it marks the next unpaid installment for you and
  records which transaction it was. The amount does not have to match to the cent: a tax bill
  arrives with penalties and rounding, so the payment is recorded and any difference is shown
  beside it rather than the match being refused.

### Changed

- **The page guides now start collapsed on every page.** The "What is this page for?" panel used
  to open itself on any page with nothing on it. It no longer does, anywhere: it opens when you
  click it and not before. An empty page already explains itself with the message and the button
  in the middle of it.
- **Payment-matching rules work on bills as well as loans.** A matched transaction marks an
  installment instead of moving a balance, and one transaction can still only ever be linked once
  — a loan and a bill whose rules both match the same merchant cannot both claim it.
- **Undoing an import now un-marks the installments that import paid.** Previously the link would
  have been dropped while the installment stayed marked paid by a transaction that no longer
  existed. Installments you marked by hand are never touched by an undo.

### Fixed

- **A bill's own dates and its schedule are kept apart.** Choosing Bill as an item's type hides
  the billing cycle, the product fields and the loan fields, which do not apply to it — and
  changing a type's kind away from Bill keeps every due date you typed rather than deleting them.
  They simply stop being read, and they come back if you change the kind back.

## [1.11.0] - 2026-08-24

### Changed

- **Editable cells now save themselves.** Choosing a category, a person, a budget limit, a
  cardholder, an item type or its kind, or renaming a category and marking it tax-relevant on
  Settings → Categories, used to mean picking a value and then clicking a Save button next to
  it. The value is now saved the moment you pick it — a tick appears beside the control — and
  a text box saves when you press Enter or click away, and only if you changed something.
  Nothing saves while you are still typing.
- **If a save is refused, nothing is silently lost.** The control goes back to its previous
  value and the reason appears in red beside it, instead of the change appearing to stick.
- **Row actions moved into a single ⋯ menu.** On Transactions, that menu holds Rename, Split,
  Create warranty and the loan assignments; on Settings → Accounts and Settings → Users it
  holds the buttons that used to sit side by side in the last column. Reset password opens a
  row beneath instead of living in the menu, so a half-typed password cannot be thrown away by
  a stray click.
- **The wide tables fit on a desktop again.** Transactions went from needing 76rem of width to
  68rem and Budgets from 60rem to 56rem, because the width was going to buttons rather than to
  data. A narrow screen still scrolls sideways, and no column has been narrowed to pay for it.
- **Actions that change more than one row still ask first.** "Apply to all N matching",
  "Mark as transfer", "Accept", and every deactivate, delete, archive and undo keep their own
  button. Only single-row, reversible edits save themselves.

### Fixed

- **The action controls at the end of a transactions row no longer get cut off.** They read
  "Cre…", "Spli…" and "Assign to l…" when the table was scrolled; the menu that replaced them
  is positioned against the window rather than inside the scrolling table, so it cannot be
  clipped — including on the last row of a long table.
- **The review page's apply-to-all row no longer widens the page past a phone viewport.**

## [1.10.3] - 2026-08-24

### Fixed

- **On a phone, 1.10.1 broke the transactions table badly.** Instead of the table scrolling
  sideways, its columns were squeezed until the description was one character wide, printing
  merchant names down the screen a letter per line. 1.10.1's notes promised narrow screens would
  scroll; they could not, because the table was never allowed to be wider than the screen in the
  first place. It is now, so a narrow screen scrolls and every column keeps its size. **This was a
  regression introduced in 1.10.1 — if you are on 1.10.1, update.**
- **The account column no longer cuts names to "Amex…".** 1.10.1 narrowed it and relied on hovering
  to reveal the rest, which is no use on a phone. It is wider now and shows the whole name.
- **Rows on the transactions page are shorter again.** The buttons at the end of each row were
  stacking three deep and making every row unnecessarily tall.

## [1.10.2] - 2026-08-24

### Fixed

- **The add form asked for things the chosen type does not have.** Picking Loan still showed
  Model, Serial number and Price — and Price sat directly above Original amount, so the form asked
  for the same fact twice and stored neither answer where a loan keeps it. Those three now appear
  only for a warranty, which is the only kind that describes a physical purchase. A subscription
  and a contract keep their billing pair; a loan keeps its original amount, rate and balance.
- **The submit button said "Save warranty" whatever you were saving.** It now names the kind you
  picked, so it cannot contradict the Type selector directly above it.

### Changed

- **An item's type is now fixed once it has been saved.** The type decides which fields the form
  offers, so changing it later left the old kind's values stranded in a record that no longer had
  anywhere to show them. The edit form displays the type instead of offering it, and the server
  refuses a change even if the request is crafted by hand. If you picked the wrong type, delete the
  item and add it again — and an item that already holds a value the new rules would hide keeps
  showing that field, so nothing you saved earlier can be erased by saving again.

## [1.10.1] - 2026-08-24

### Fixed

- **Tables cut off their last column and squashed the ones that mattered.** On Transactions the
  right-hand actions column was clipped at the edge of the card. On Budgets the limit column was
  squeezed so hard that "Roll over unspent" wrapped onto two lines, while the category column sat
  in empty space. One cause behind both: table columns were sized from their contents, so a long
  merchant or category name took the width it wanted and the dropdowns, inputs and buttons on the
  same row got whatever was left. Every dense table now states its column widths outright, so a
  control can no longer be starved by the text beside it. **No figure, total or balance changed —
  this is layout only.**
- The same fault was found and fixed on the **account list** in Settings (the balance sentence
  added in 1.8.0 pushed its buttons off the edge) and on the **import history** table (its Undo
  button sat behind a long filename). Four other tables were checked and left alone; two more were
  noted as close to the limit but not yet broken.
- **The import wizard's CSV preview trimmed long cells with no way to read them** — on the one
  screen whose entire job is deciding what each column contains. Hovering now shows the full value.
- **Transactions and Reports now use the width of a wide screen** instead of sitting between empty
  margins, so a long description has room on one or two lines rather than three. Pages meant for
  reading keep their narrower measure. On a small screen every table still scrolls sideways rather
  than hiding anything.

## [1.10.0] - 2026-08-23

Guidance, not arithmetic. **No financial calculation changed in this release** — no balance, no
budget, no total, no category is computed differently than it was in 1.9.0. Everything below is
about the app explaining itself. There is no database migration.

### Added

- **Help**, a new section in the sidebar and a link in the footer of every page. It has two parts:
  one suggested monthly routine, and a plain-language guide to every screen plus the features
  nothing on screen advertises — sharing packs, per-cardholder attribution on a joint card,
  retiring a bank mapping without deleting it, statement balances, receipt text search, optional
  bank sync, and backups. It ends with a short glossary. The page prints: use your browser's
  Print or Save as PDF and the sidebar, header and footer drop away, so the guide can be read on
  paper by anyone in the household who would rather not read it on a screen.
- **A getting-started card on the Dashboard** listing what is left to set up — add a bank account,
  then import your first statement — with a link straight to each. It reads the actual state of
  your data rather than remembering what you clicked, and it disappears for good once both are
  done, so there is no notice to dismiss. Members who cannot add accounts are not shown steps
  they cannot take.
- **Every screen explains itself while it is empty.** A short "What is this page for?" panel sits
  under the heading of all nine sections, open while that page has nothing to show and collapsed
  once it does — the explanation is there when you need it and out of the way when you do not.

### Fixed

- **Nineteen empty screens dead-ended onto nothing.** Every empty list, panel and report now
  offers the next step, and the offer matches the reason it is empty: create the first one, clear
  a filter that is hiding existing rows, import older statements when a chart needs more months,
  or open the setting that has not been configured yet. Two report panels were mislabelled as
  needing more history when they were really waiting on a setting — "no balances recorded" and
  "nothing marked tax-relevant" now point at the setting that fixes them instead of at Import,
  where nothing you did would have helped.
- **The README described sharing packs backwards.** It called a pack "a redacted slice of your
  data" to hand to an accountant. A pack contains no transaction, amount, balance, receipt or
  person: it carries your categories and the merchant rules the categorizer has learned, or your
  import column mappings. It is safe to give to anyone, and of no use to an accountant — for real
  figures, export a CSV from Reports. The old wording overstated what a pack reveals, which is the
  worse direction for a claim about privacy to be wrong in.
- The Dashboard no longer shows an admin the same "add your bank accounts" prompt twice, once as a
  banner and once as a setup step.

## [1.9.0] - 2026-08-23

### Changed

- Moved to Next.js 16 and React 19.2. Nothing about how you use the app changes. This is the
  web framework the app is built on, and staying current on it is what keeps security fixes
  available — the three advisories that could not be closed in 1.8.1 are closed by this upgrade,
  taking the project from twelve open advisories at the start of the day to six, none of which
  can be reached by a running install. Builds are also faster, since the new build system is now
  the default.
- The request filter that redirects you to the login page when your session has expired now runs
  on the same Node runtime as the rest of the app rather than a separate restricted one. Verified
  by hand against a real production build: pages redirect, API routes answer 401 instead of
  redirecting, the login and setup pages stay reachable, and the security headers still go out on
  every response.

### Security

- Closed the last three advisories that needed the framework upgrade to fix (`next`, and the
  `postcss` and `sharp` libraries it pulls in). The `sharp` one was the only one of the three with
  any path to a running install, since it is what resizes uploaded receipt photos.
- Stopped the release image from carrying files it never needed. The new build system copies more
  of the project into the shipped image than the old one did, which would have included this
  project's own test suite and internal working notes. Neither belongs in a published image, and
  both are now excluded before the image is built. Nothing was ever published — this was caught
  while preparing this release.

## [1.8.1] - 2026-08-23

### Changed

- Moved the build's type checker to TypeScript 6.0.3. Nothing about the running app changes —
  the type checker only inspects the code, it does not produce what ships — but it is the
  required stepping stone to TypeScript 7, whose speed gains this project will take once its
  ecosystem is ready. TypeScript 7.0 deliberately ships without a programmatic API until 7.1,
  which several tools here and in Next.js still depend on, so 6.0.3 is where this sits until
  then.

### Security

- Updated the database library and the scheduler to versions without published advisories
  (`drizzle-orm` 0.45.2, `node-cron` 4.6.0), taking the project from twelve open advisories to
  nine. Nothing about how the app behaves changes. The database one was the only advisory that
  touched how your data is queried; it was almost certainly not reachable here, since it
  concerns table and column names and this app never builds those from anything you type, but
  it is fixed rather than argued about. Of the nine that remain, five only affect the machine
  that builds the app and never reach a running install, and the rest are fixed by the Next.js
  upgrade in the next release.

## [1.8.0] - 2026-08-23

### Added

- **Your bank's own balance column now drives your account balances.** If a statement carries a
  running balance — TD's chequing export does, in its fifth column — map it once in the import
  mapping and every import records that balance for each statement date. The built-in TD
  Chequing/Debit mapping ships with it already set, so it just works. Nothing is inferred: these
  are the bank's own figures, per date.
- **Balances now stay current between imports.** An account's balance is worked out as the most
  recent recorded balance plus everything that has moved since, so it no longer sits frozen at
  whatever the last snapshot said. For a card whose export has no balance column, enter the
  statement balance once and the transactions carry it forward from there — a credit-card export
  is a complete ledger, so that arithmetic is exact rather than an estimate. Entering a fresh
  balance at any date re-anchors everything after it, so a number that has drifted corrects
  itself instead of staying wrong.
- **Statements are now checked against your own transactions.** Two consecutive statement
  balances should differ by exactly the transactions between them. When they do not, Settings ->
  Accounts says so and names the period, because that gap is usually a statement you never
  imported. It only reports — nothing is adjusted for you, and no filler transaction is invented.
- **Credit-card balances are entered as what you owe.** The field on a credit account now says
  "Amount currently owed" and stores it as a debt, instead of taking a signed number and trusting
  you to get the sign right.

### Fixed

- The dashboard's Coming up card contradicted itself, showing a total for the next 30 days above
  a sentence counting only what falls before month end — so a bill due next month made it read
  "$77.00" and "$0.00 of bills are still to come" at the same time. Both figures were right and
  both are worth having; the card now says which window each one covers.
- Category dropdowns listed parents and children in creation order, so a child could sit nowhere
  near its parent. Every category dropdown in the app now groups children under their parent, in
  the same order the Budgets page uses.
- The receipt scanner could load itself twice on a slow phone. If the first attempt took more
  than fifteen seconds, the next photo started a second copy of the image-processing engine
  alongside the first, doubling its memory use on exactly the device that was already struggling.

## [1.7.0] - 2026-08-23

### Added

- **A transaction can now be split across several categories.** One trip to a warehouse store
  is rarely one category, and until now the whole amount had to land in a single one. A row's
  Split action divides it into as many parts as you like, each with its own category and an
  optional note, and it will not save until the parts add up to the transaction exactly. Every
  budget, report and prediction then counts that transaction once, at its parts. A split row
  shows a badge instead of a category name, and Remove split puts it back. Two consequences
  worth knowing: a split transaction leaves the review queue, because you have already said
  where its money went, and the bulk Categorize and Mark transfer buttons skip split rows and
  tell you how many they skipped, since either one would contradict the split. Marking who
  spent it still works normally. CSV export writes one line per part, so a spreadsheet adds up
  to the same totals the app shows.
- **SimpleFIN accounts can sync on their own, every 6 hours, every 12 hours, daily or weekly.**
  Settings -> Connections now has an Automatic sync setting, off until you choose an interval.
  Everything the app tells you is only as current as its data, so this is the difference
  between reports that describe last month and reports that describe now. If a sync fails you
  get one notification that day, and no more. A day whose SimpleFIN request allowance is
  already spent is not treated as a failure and says nothing, since that is the service
  working as designed rather than something to fix.
- **Net worth over time, on Reports and as a dashboard figure.** Every sync now records each
  account's balance, and balances can also be typed in by hand for accounts that do not sync,
  in the same Update account form as everything else. The chart shows what you own, what you
  owe including loans, and the difference, month by month. Two deliberate honesty rules: no
  month is drawn before the first balance was recorded, so the line never invents history, and
  when accounts have no balance yet the card says how many, so a figure is never quietly
  incomplete. This history only accumulates going forward, so the chart is thin at first and
  becomes useful with a few months behind it.
- **A Coming up card showing what the month still owes.** Subscriptions and contracts with a
  billing cycle and amount now project their next due dates, with a total, alongside what the
  budgets have left. Surprises are what actually break a budget, and this is the part the app
  could see coming and was not saying. Bills anchored on the 31st behave correctly in short
  months.
- **Budgets can roll unspent money forward.** Insurance, property tax, car repairs and gifts do
  not fit a flat monthly limit, and every month one of them lands the budget reads as blown,
  which teaches everyone to ignore budgets. Any category can now carry its leftover forward
  from the month you switch it on. Only leftovers carry, never overspend, so one expensive
  month cannot borrow against the next, and the page shows the base limit and the carried
  amount separately so a limit never looks mysteriously larger than what you typed. Budget
  alerts respect the carry, so a category covered by its own leftovers stops warning you.
  Suggested budgets still work from the limit you typed, not the carried total.
- **Three more Reports cards.** Top merchants, which the dashboard had for the current month
  only, now answers the same question over any range. Year over year puts a month beside the
  month before it and the same month last year, which is the only fair way to read utilities,
  holidays and anything else seasonal. Cash flow adds income, spend and the share you kept, and
  says plainly when there was no income rather than printing a percentage of nothing.
- **Tax-relevant categories and a tax year report.** Mark categories as tax relevant in
  Settings -> Managers, and Reports will total a full year of them per person, with a CSV to
  download. One thing to watch: if you flag both a parent category and one of its children,
  the parent's figure already includes the child and the child also has its own row, so the
  rows overlap on purpose. The card says so, because adding up the column is exactly what
  someone does at tax time.
- **Each loan says roughly when it will be paid off.** Based on what has actually been paid
  over the last six complete months, not on the interest rate, which this app still only ever
  displays. The current month is left out because it is usually part way through and would
  understate the pace.
- **An optional monthly summary.** Off unless you turn it on. Early in each month it reports
  the month just finished: what came in and went out, how the budgets did, and the five
  merchants that took the most. It is built from the same figures the pages show, so it cannot
  disagree with them, and it means someone who never opens the app still knows where the
  household stands.
- **The app can be installed on a phone's home screen.** It gets its own icon and opens in its
  own window instead of a browser tab. There is no offline mode: this app lives on your
  network, and cached financial data that might be days stale would be worse than no data.

### Changed

- **One Update account form replaced three separate buttons on Settings -> Accounts.** Each row
  carried a rename box, an owner dropdown, a mapping dropdown and three nearly identical save
  buttons. It is now one form that saves the name, owner, mapping and balance together, plus
  Deactivate. Nothing was removed except the clutter.
- **The scheduler is now allowed to sync.** Until this release it deliberately never could, and
  that rule was enforced by a test. Automatic sync replaces it with a narrower rule: exactly
  one place in the code may start a sync, and only when you have turned the setting on.

### Fixed

Both of these predate this release. Everything else the review turned up was in code written
for this release and never reached a running install, so it is not listed here.

- **Editing a limit you had already set did not wake the budget alerts.** Budget alerts skip
  recomputing when nothing appears to have changed, and that judgement could not see an edit to
  an existing month's limit, only a brand new one. So lowering a limit you had already set left
  the alerts judging your spending against the old number until some unrelated transaction
  happened to land. Worse, re-typing the limit could not be used to force it either, which is
  the obvious thing to try.
- **A failed update check said nothing at all.** If the daily check for a new version failed
  before it started, it stopped silently. Nothing crashed, but unlike every other background
  job it wrote no log line, so there was nothing to explain why update checks had gone quiet.
  It now reports a failure the way the backup and notification jobs do.

## [1.6.0] - 2026-08-22

### Added

- **A joint card statement now attributes each row to the right person.** Before this
  release, every row from a shared account statement landed on whoever owned the account, so
  one person's budgets and reports quietly absorbed a partner's spending too. A mapping can
  now name the column that carries the cardholder (the card member's name or the card's own
  suffix both work), and on the import preview screen you assign each card number to a person
  once. From then on every row lands on the right person automatically. A card the mapping
  does not recognize, or one that was never assigned, falls back to the account owner exactly
  like before, and the message after committing an import tells you the split, for example
  "8 rows to Alex, 5 rows to Sam, 2 rows to the account owner (no card match)," so a
  wrong assignment is obvious right away.
- **Any import mapping, including a built-in bank preset, can now be deactivated.** The
  built-in presets still cannot be deleted, but there was no way to get a bank you do not use
  off the import picker at all. Settings -> Managers can now deactivate any mapping and
  reactivate it later. An account already pinned to a deactivated mapping keeps that pin. It
  just goes dormant until the mapping is turned back on, and everything resumes without you
  touching the account again, as long as you don't import into that account under a different
  mapping while the original is still deactivated. Do that, and the mapping you actually used
  becomes the new pin. Reactivating the original will not bring the old pin back; you would
  need to set it again yourself under Settings -> Accounts.
- **Settings -> Accounts now shows and sets each account's pinned import mapping.** The pin
  already existed, Budget Tracker has remembered the mapping you last used successfully for
  an account since it was first added, but nothing on screen showed what it was, and the only
  way to change it was to run a full import. The Accounts page now shows the pinned mapping by
  name, or "none," and lets you set or clear it directly.

### Fixed

- **An account pinned to a mapping that had since become unavailable left the import screen
  with no mapping actually selected.** The dropdown looked normal, but the pin it was silently
  keying off no longer matched anything offered, so an import could go out under the wrong
  mapping with no visible sign of it. The screen now treats that case exactly like an
  unpinned account and picks a real mapping to start from.

## [1.5.1] - 2026-08-22

### Fixed

- **Settings -> Managers was completely broken by the 1.5.0 update.** The page returned an
  error instead of loading, for every admin, the moment this app ran on a real server instead
  of under a test. One file behind that page breaks a rule the real server enforces that
  neither the test suite nor the build ever check: a file marked this way may only export
  async functions, and one export there was a plain list of route names instead of a function.
  The page works again, and a new automated check now reads every file carrying that rule and
  fails the moment anything besides an async function is exported from one, so this exact
  mistake cannot ship a second time.
- **One import mapping that could no longer be read used to take that same page down with it.**
  Settings -> Managers is also the only screen that can delete a mapping, so the page you
  needed to fix the problem was the page the problem broke. A mapping like that now still shows
  up in the list, clearly marked as unreadable, and can still be deleted instead of wrecking the
  whole page.

## [1.5.0] - 2026-08-22

### Changed

- **Receipts are read by a new engine.** Photographs of receipts, which is what most
  receipts are, come back with far more of the text intact: the vendor, the date and the
  total are found where they were being missed before. Nothing about uploading changes and
  nothing you have already saved is touched. If you want an old receipt read again, the
  Re-run OCR button on its item does exactly that.
- **A few machines cannot run the new engine.** Budget Tracker checks once, the first time
  it reads a receipt after this update, and goes back to the older engine if the check does
  not survive. Receipts still upload and are still read. Settings -> About says so, with the
  reason, when that happens. There is nothing to configure either way.

### Added

- **Your phone straightens the receipt before it uploads.** Take the photo the way you
  already do and the browser finds the paper, squares it up and crops the counter out. It
  shows you the before and after for four seconds and then sends the straightened one; a
  button sends the original instead. If any of that fails, the original uploads and you are
  not told about it, because there is nothing you would do differently. This has been proven
  against a stand-in for the browser's own image-processing step, not yet against a real
  phone in a real browser, so keep an eye on the first few receipts you scan after this
  update.
- **The image is larger.** It now carries the recognition models inside it, so an install
  with no internet works exactly the same as one with it, plus the scanner your browser
  downloads once and caches.
- **Every change now runs the full test suite before it can be released.** A push or a pull
  request runs the whole suite and the typechecker, and a release tag can no longer publish
  an image unless that suite passes. Until this release, every check this project had ever
  passed was one run by hand on one machine.

### Fixed

- The release workflow no longer claims the OCR assets are the same on every processor. They
  were, and now one of them is not.
- **CSV import figures out the date format for you, and says so when it cannot be sure.**
  A file re-saved on Windows, where `28 May 2026` became `26-May-26`, used to fail outright.
  The mapping screen now samples the date column itself and offers a one-click switch when it
  recognizes a different format than the one selected. When the same text could honestly
  mean two different dates depending on which side is the day, it warns you plainly instead
  of quietly picking one, on both the regular import screen and the new-bank setup wizard.
- **An import mapping can finally be deleted.** The built-in bank presets stay protected.
  Deleting any other mapping clears its references first: an account loses only a remembered
  default and a past import loses only the record of which mapping it used. Neither the
  account nor the import itself is touched, and the delete is no longer refused.
- **A new or renamed category shows up everywhere, not just on the managers page.** The
  dashboard, budgets, reports, transactions and review pages now all refresh when a category
  changes, so a new child category appears right away instead of after the page cache expires.
- **The new engine can be switched off by hand if it misbehaves.** One line in the
  container's environment settings and a restart send every receipt back through the older
  engine immediately, without waiting for the automatic check to run again.
- **A receipt that crashes the app no longer restarts it forever.** After a few failed
  attempts across restarts, that one receipt is marked unreadable instead of taking the
  whole app down every ten minutes.
- **Settings -> About now names the engine currently reading your receipts**, and says so
  plainly if receipts have stopped being read altogether rather than one failure at a time.
- **The scanner's before/after preview, and the plain receipt thumbnail next to it, now
  actually show a picture.** Both were silently blocked by this app's own browser security
  rules; receipts still uploaded and were still read, the image just never appeared. The
  thumbnail has been broken this way since the warranty feature first shipped, unnoticed
  because the rule that blocks it does not apply under the test tooling this app's suite
  runs in.

### Security

- **The two scanner files your browser downloads are now pinned by checksum**, the same
  integrity check the recognition models already had. A tampered or truncated copy fails the
  build instead of being served to every browser in the house.

## [1.4.0] - 2026-08-19

This release adds no migration, no table and no column, and it makes no outbound connection it
did not make before.

### Added

- **A suggested monthly budget for every category with enough history.** Budgets shows what
  the last six full months point at, and one button writes it. The number is the median of
  those months, nudged half way toward a rising or falling trend, adjusted for the same month
  last year once there is enough history to know what that month usually looks like, capped at
  three times the median and rounded up to the dollar. Suggestions appear once there are three
  full calendar months, and each one carries a confidence label you can see before you press.
- **Apply all suggestions**, per section, which fills in only the categories you have not set a
  limit for. Nothing you have typed is ever changed, and the message tells you how many were
  set and how many were skipped.
- **A pace projection from the seventh of the month.** Each category with a limit shows where
  the month is heading if the rest of it looks like the part already spent, in the same colour
  the progress bar uses when a budget is blown. It says out loud what it assumes.
- **A Category baselines card on Reports**, with each category's median, average, trend and
  suggested amount over the last six full calendar months. It deliberately does not follow the
  date filter above it, and the card says why.
- **Six new notifications**, off or on per person per channel in the toggle matrix you already
  have: a budget on pace to go over, an unusually large charge, a recurring charge that went
  up, a possible duplicate charge, and two start-of-month summaries. Like every notification
  before them, they send nothing to anybody who has not set up a channel.
- **Date-range presets.** Reports and Transactions get one picker with This month, Last month,
  Last 3 months, Last 6 months, Year to date, Last year and Custom. The range lives in the URL
  as a name rather than a pair of dates, so a phone in another timezone sees the same
  "This month" the server does, and the Export CSV link covers exactly what the page shows.

### Changed

- Transactions remembers the dates you filtered by when you reload the page. It still shows
  everything by default, because that is the page you open to find a charge from March.

## [1.3.1] - 2026-08-18

### Changed

- **The prebuilt-image compose file now drives Watchtower from the app instead of polling
  daily.** If you replace your compose file with the new one, updates are OFF until you turn
  them on: open Settings -> About and press "Enable update checks", once. Existing installs
  that keep their current compose keep their daily poll and carry on exactly as before; the
  app notices, and tells you how to move over. docs/INSTALL-SYNOLOGY.md has the three steps.

### Added

- **In-app update checks, off until you ask for them.** Settings -> About gains an Updates
  card. Switch it on and once a day the app asks GitHub whether a newer version of Budget
  Tracker has been published. That request carries the version you are running and nothing
  else: not your data, not your address, not how many people use this install. Until you
  press the button it makes no such request at all.
- **Small updates install themselves; a major version never does.** Bug-fix and feature
  releases are applied unattended through the Watchtower companion. A major version is parked
  behind a screen that shows that version's own release notes, a plain warning that your data
  is not touched, and a confirm button with the version number in its label. There is no
  setting that changes this.
- **A notification when an update is waiting**, for admins, on whichever channel they already
  use. It fires only when the app will not apply the update itself.
- **Loan money-tracking.** A loan item in Contracts & Coverage now carries what you borrowed,
  the interest rate (shown for reference, never used in a calculation), the balance still
  owed, and its regular payment. The form says "Payment" and "per month" for a loan, where a
  subscription says "Billing" and "/ month".
- **Payment matching.** Tell a loan what its payments look like on your statement and the
  balance goes down on its own as they land, with an opt-in pass over the last twelve months
  for the case where the balance you typed predates them. The payment still counts in your
  budget and in your reports, because it is money that left the household.
- **A Loans card on the dashboard** showing the total owed, a payoff bar and the next payment
  date, and a **Debt over time** line on the Reports page. The line breaks where a loan's
  history is unknown rather than inventing a number.

### Fixed

- **Telegram setup no longer forces you to have a chat ID before you can save a bot token.**
  Pasting a token and pressing Save used to be rejected outright if the chat ID field was
  still empty. It now saves the token on its own, tells you to press Detect chat ID (or type
  one in) and save again, and only refuses the save if Enabled is ticked with no chat ID set.
- The release workflow moves to actions/checkout@v5 and actions/setup-node@v5, clearing the
  Node 24 deprecation warnings.
- The Docker build no longer warns about the build-stage SECRET_KEY placeholder.
- Two notification tests were passing without exercising the rule they named, and a third
  asserted less than its title claimed. All three now prove what they say.
- An unreachable third relay check in the notifications test-send path is gone, and the one
  in the outbox that IS load-bearing now says so.

## [1.3.0] - 2026-08-17

### Added

- **Notifications.** A new Settings -> Notifications page tells the household about the
  things it would otherwise have to remember to check on: something coming due, a budget
  getting close or blown through, the nightly backup failing, a new sign-in, a restore
  finishing, or nothing imported in a while. Eight events in total, each switchable per
  person and per channel.
- **Two channels.** A personal Telegram bot per user, and a household SMTP relay with a
  personal destination address per user. Email setup has one-press presets for Brevo,
  SMTP2GO and Gmail, plus a Custom option for anything else.
- **Send test** on every channel, so nobody has to trust that setup worked and wait for
  the real thing to fire.
- **Built-in setup guides**, written for someone who has never touched SMTP or a Telegram
  bot before, one for Telegram and one per email preset, shown right beside the form they
  describe. A **Detect chat ID** button asks Telegram which conversations your bot has
  heard from and lists them by name, so nobody has to copy a numeric id out of a raw JSON
  page.
- **Per-person schedule and threshold controls**: the warning window before something
  comes due, the budget percentage that counts as close, the staleness period for "nothing
  imported lately", and the hour the daily and weekly messages go out. Daily and weekly
  sends catch up on a missed slot after downtime instead of silently skipping it.
- **Recent deliveries** on the same page, showing what was sent, on which channel, and the
  provider's own error text when a send failed.

### Security

- The SMTP password and every Telegram bot token are encrypted at rest under keys derived
  from `SECRET_KEY`, the same way the existing TOTP secrets and the SimpleFIN access URL
  already are. They are never sent back to the browser, never logged, and shown masked in
  the form after saving.
- **A new sign-in alert is on by default**, naming the time, IP address and browser, so a
  household notices a login it did not expect.
- **Dormant until configured.** With no channel set up, notifications make no outbound
  connection at all, and the only two destinations the feature can ever reach, once
  someone does configure it, are `api.telegram.org` and the SMTP server an admin typed in.

## [1.2.4] - 2026-08-17

### Fixed

- **Edit no longer opens below the item detail view.** On a Contracts & Coverage item's
  detail page, clicking Edit used to render the edit form BELOW the still-visible read-only
  view, so a scrolled-down member saw no change and assumed the click did nothing. The edit
  form now replaces the read-only view in place; Cancel edit (or a successful save) restores
  the view.
- **Success message now names the item's actual kind.** Saving an edit used to always say
  "Warranty updated.", even for a subscription, contract, or loan. The confirmation now reads
  "Subscription updated.", "Contract updated.", "Loan updated.", or "Warranty updated." to
  match the item's own type, reusing the existing per-kind noun matrix in
  `src/lib/warranty/constants.ts`. A handful of generic error strings in `actions.ts` that
  hard-coded "warranty" regardless of kind (e.g. "That warranty no longer exists.") were swept
  to the neutral "item" wording at the same time.

## [1.2.3] - 2026-08-17

### Added

- **Automatic updates for the prebuilt-image install.** `install/synology-compose-pull.yml`
  now ships a Watchtower companion service alongside `budget-tracker`. Watchtower polls GHCR
  once a day, pulls a newer `:latest` image when one is published, and recreates the
  container against it. You no longer need to re-pull manually or click Update in Container
  Manager. Database migrations already run automatically on boot, so the container can be
  replaced unattended without any extra step. Scoped to this app only via
  `com.centurylinklabs.watchtower.enable: "true"` on the budget-tracker service and
  `WATCHTOWER_LABEL_ENABLE` on watchtower, so the socket access it needs never reaches any
  other container on the host.
- **Billing cycle and amount for subscriptions and contracts.** The add/edit item form now
  shows a Billing cycle select (Monthly/Annual, defaulting to "Not set") and an amount field
  for items whose type is a subscription or contract, never for warranty or loan. The item
  detail page and the items list show the formatted amount and cycle (e.g. "$15.99 / month")
  wherever it is set. Enforced server-side by looking up the selected type's kind, matching
  every other kind-dependent rule in the tracker (migration `0005_billing_cycle.sql` adds the
  two nullable, CHECK-constrained columns to `warranty_items`).

### Changed

- Pinning `synology-compose-pull.yml` to a specific version tag now also means opting out of
  auto-updates: Watchtower only replaces a container when a newer image lands for the tag it
  is already running, so a pinned numeric tag is left alone. The compose file's comments and
  `docs/INSTALL-SYNOLOGY.md` now document this trade-off and how to remove the watchtower
  service entirely if you would rather it not run at all.
- `docs/INSTALL-SYNOLOGY.md`'s update instructions now lead with "nothing to do" for the
  default auto-updating install, keep the manual tag-edit path for pinned installs, and note
  that Container Manager's Image tab "Update" button does not work for GHCR images (Docker
  Hub only), which is why Watchtower exists in the compose file at all.

### Fixed

- Existing pre-1.2.3 installs of the prebuilt image had no update mechanism at all: Container
  Manager cannot detect GHCR updates and never re-pulls an already-present `:latest` tag, so
  those installs were effectively stuck on whatever image they first pulled. Documented the
  one-time YAML-replace step to adopt the new compose file and gain auto-updates.
- An open-ended item (the "no end date" / Lifetime checkbox) used to render its end date as a
  bare blank or em dash on the items list and detail page, indistinguishable from missing data.
  It now shows a proper per-kind word instead: "Lifetime" for a warranty or subscription,
  "Ongoing" for a contract, "Open-ended" for a loan. Open-ended items were already excluded
  from the dashboard's "Coming due" widget and every expiring-soon query; a regression test
  now pins that guarantee.
- Mobile menu now opens in view when scrolled (was rendering off-screen at page top).

## [1.2.2] - 2026-08-17

### Added

- **Contract and loan item kinds.** Item types now carry a `kind` (warranty, subscription,
  contract, or loan) alongside the existing subscription flag (kept, and derived from `kind`
  on every write). Loans and contracts reuse the exact same start-date/term/end-date fields as
  warranties and subscriptions; loans are dates and documents only, with no balance, payment
  schedule, or interest math (deliberate scope cut).
- **Kind-aware wording** throughout the tracker: the add/edit forms, the list, the detail page
  and the dashboard widget all show labels and verbs (start date / term / end date / "expires"
  vs. "cancel by" vs. "ends on" vs. "paid off by") that follow the item's own kind, and, on
  the add and edit forms, follow the **currently selected type live**, before saving.

### Changed

- **The warranty tracker is renamed "Contracts & Coverage"** in the navigation, the list page
  title and the add-item header. The rename reflects user feedback that the tracker had grown
  past warranties alone. Labels only: every route, action and field name is unchanged.
- Form labels changed to match the new kind matrix: "Warranty length" → "Warranty (months)",
  a subscription's "Period start" → "Start date", "Period length" → "Duration (months)", and
  the "Cancel by" label → "Cancel-by date" (detail page) / "Active through" (live badge).
  Deliberate, owner-approved wording changes. See the design spec §19.12 for the full list.
- Dashboard widget retitled "Warranties expiring soon" → **"Coming due"**.
- List page empty state retitled "No warranties yet" → "Nothing tracked yet", naming all four
  kinds.

## [1.2.1] - 2026-08-17

### Added

- **Zero-config SECRET_KEY.** A fresh install no longer needs one set at all: if `SECRET_KEY`
  is unset on first boot, the app generates a random key itself at `data/secret.key` and
  reuses it on every start after that. Setting `SECRET_KEY` yourself still works exactly as
  before and always takes precedence. This only removes the requirement, not the option.
- **Prebuilt multi-arch images on GHCR.** Tagging a release (`v*`) or running the new
  `Release image` workflow by hand builds and pushes `ghcr.io/vibelogiccode/budgettracker`
  for linux/amd64 and linux/arm64, tagged with both the version and `latest`. Paired with a
  new pull-only compose file, `install/synology-compose-pull.yml`, installing no longer
  requires a source checkout or a `docker build`. It is an Immich-style paste-and-go install
  on Synology, QNAP, Unraid, or any other Docker host.

### Changed

- `docker-compose.yml`, `install/synology-compose.yml` and `install/synology-compose-pull.yml`
  no longer require `SECRET_KEY` to be set before starting: the pull compose drops the
  placeholder line entirely, and the other two ship it commented out as an optional override.
  The install scripts (`install-linux.sh`, `install-windows.ps1`, `install-synology.sh`) are
  unchanged: they still generate a `.env` with its own `SECRET_KEY` up front, which remains
  best practice for a script-driven install and simply takes precedence over the generated
  file, same as any other explicitly-set `SECRET_KEY`.

## [1.2.0] - 2026-08-17

**Verify after updating:** restore a backup once via Settings → Backups → Restore: the app
will restart itself, be unreachable for about 30 seconds, and show the restore outcome on
Settings → Backups when it comes back. If your container runs without a restart policy
(docker-compose.yml ships restart: unless-stopped, so this is only relevant for a custom
setup), starting it back up by hand applies the restore the same way.

### Added

- **Restore from Settings.** Restoring a backup no longer requires stopping the container by
  hand: pick a backup on **Settings → Backups**, tick the confirm box and click **Restore and
  restart**. The archive is fully validated before anything is staged, then the app restarts
  itself and applies the restore on the way back up, before the database is opened. The page
  is unreachable for about 30 seconds, and refreshing it afterwards shows whether the restore
  succeeded. The previous database and (for a `.tar.gz` restore) the previous receipts folder
  are kept as timestamped safety copies and swept after 30 days, with the most recent of each
  always kept. If the container has no restart policy, nothing is lost: the request survives
  on disk and is applied the next time the app is started, by hand or otherwise. A backup made
  by a newer version of Budget Tracker than the one running is refused with an explanation.
- **A modern visual redesign**, light and dark, following your device's theme by default with
  a manual toggle in the header that remembers your choice. Every page (dashboard,
  transactions, import, review, budgets, goals, reports, warranties and every settings page)
  now shares one design system: a real navigation rail on desktop that collapses to a top bar
  and menu on phones, consistent cards, tables, buttons and empty states, and signed amounts
  coloured by sign. Accessibility pass included: clearer focus rings, labelled icon-only
  buttons, and form fields properly associated with their labels.

### Changed

- The `restore-backup` CLI gains `--allow-newer` to bypass the one-way migration guard for a
  genuine disaster-recovery case, and now takes its own timestamped safety copy of the
  database (and receipts, for an archive) before writing anything, with the same preflight
  validation the in-app restore uses.
- The README and INSTALL guides now lead with the Settings → Backups restore path, keeping the
  CLI procedure as the documented fallback for when the app will not start at all.

### Fixed

- Synology installs no longer assume `/volume1`: the installer roots at wherever the project
  checkout actually lives, so any-volume installs work correctly.
- An inherited Synology ACL on the data directory could leave the database unopenable
  (`SQLITE_CANTOPEN`) even with permissions showing `777`; the installer now removes the
  inherited ACL so the container can actually write to it.
- Existing Synology installs updating from the old absolute-path compose file: move your
  existing `data` folder into the project folder (or keep your old absolute-path `volumes:`
  line) before pasting in the new compose, otherwise the app boots empty against a fresh
  `./data`.

### Security

- Restoring a backup is admin-only and same-origin-checked, and restorable artifacts are
  limited to files already inside `data/backups` that match the backup naming pattern.
- A backup made by a newer version of Budget Tracker than the one running is refused (the
  `restore-backup` CLI's `--allow-newer` flag overrides this for disaster recovery).
- The Synology data directory is no longer created world-writable: the installer now sets
  `chmod 770` instead of `777`.

## [1.1.0] - 2026-08-16

### Added

- **Warranty tracker.** Record what you bought, who owns it, what it cost and how long it is
  covered: months, or a Lifetime tick for the things that never expire. A new Warranties
  page lists everything with an at-a-glance badge: active, expiring soon, expired, lifetime,
  or term unknown.
- **Item types**, admin-maintained under **Settings → Item types** (Laptop, Appliance and
  Subscription seeded), and **subscription tracking**: a subscription item reuses the same
  purchase-date/months fields as a period start and length, is labelled "cancel by" instead
  of "expires" throughout, and is covered by the same dashboard reminder before the period
  ends. A type still in use by an item cannot be deleted until those items are moved to
  another type.
- **Receipts as evidence.** Photograph a receipt with your phone (the Add form opens the rear
  camera directly) or attach a PDF. Files are stored on the data volume beside the database
  and are only ever served to a signed-in member.
- **Every word on the receipt is searchable.** Receipts are read by an OCR engine that runs
  entirely on the server with no internet connection, and the text is folded into a full-text
  index. Searching for a store name, a model number or a line item finds the item, and
  typing `metro` finds `MÉTRO`.
- **Suggest and confirm.** After a receipt is read, the purchase date, vendor and total are
  proposed in the form. Nothing is ever saved without you pressing Save, and a field you have
  already typed into is never overwritten.
- **Warranties expiring soon** on the dashboard: the next 60 days, top five, scoped by the
  person switcher, and hidden entirely when there is nothing to show.
- **Create warranty** from a transaction row, which fills in the date, the price and the
  vendor from the ledger entry and links the two.
- Forced password change on first login. A user created by an admin, or whose password an
  admin has reset, must choose their own password before any other page opens. Changing it
  signs them out everywhere else and keeps the browser they are using signed in.
- Goals can be un-archived: a "Show archived" toggle on the Goals page, with a Restore
  button on each archived goal.
- The import preview now reports how many rows the profile's skip rules dropped, so a
  mis-typed rule no longer looks like a short file.
- Settings gains an About panel showing the running version and this changelog, a version
  string in the page footer, and a `version` field on `/api/health`.

### Changed

- **Backups are now `.tar.gz` archives** containing the database *and* every receipt file,
  instead of a bare `.db` copy. Older `.db` backups from v1.0.0 are still listed, still
  counted against your retention setting, and still restore. Restoring one leaves your
  receipts folder completely untouched. A v1.1 archive cannot be restored by a v1.0.0
  install; downgrading has never been supported.
- Restoring is now driven by `npm run restore-backup`, which detects the artifact type by its
  contents rather than its file name, refuses anything it does not recognise, and moves an
  existing receipts folder aside rather than deleting it. It is still an offline procedure
  with the container stopped. There is deliberately no in-app restore button.
- Copying budgets from the previous month now includes archived categories, matching what
  the budgets page already shows for archived spend.
- A manually entered transaction runs the categorization engine even when a category was
  chosen, so a hand-typed card payment is recognised as a transfer and rename rules apply.
  The chosen category is always kept.
- Other members' personal budget sections render read-only for non-admins instead of
  offering limit inputs and a copy button that the server would refuse.
- The Budgets page shows one message banner instead of two, so a stale success can no
  longer sit next to a fresh error.

### Fixed

- CSV export now neutralises spreadsheet formula triggers (`=`, `+`, `-`, `@`, tab) in
  exported text, while leaving plain numbers (the whole Amount column) as numbers.
- Transaction search treats `%` and `_` literally instead of as SQL wildcards, so
  searching for "50%" no longer matches "5000".
- Busy guards on the import undo button and the bank-profile wizard upload prevent a
  double-click from repeating the request.
- `scripts/reset-admin-password.ts` refuses a database path that does not exist instead of
  silently creating an empty database and reporting that the account is missing.

### Security

- The receipt file route is session-authenticated with an Origin check, serves the stored
  content type rather than a sniffed one, and hands PDFs over as downloads instead of
  opening them inline: a same-origin inline PDF would run the viewer's JavaScript in this
  app's origin.
- Search input is escaped into full-text-search syntax as literal phrases, so a query
  containing a quote or the word `AND` returns results instead of an error.
- Uploaded files are accepted on their leading bytes only, never on their name or the type
  the browser claims, and are stored under server-generated names that can never contain a
  path.
- Backup archives now contain photographs of receipts. They remain unencrypted, exactly like
  the database: if you copy them off the NAS, use your backup tool's client-side encryption.
- An admin "reset MFA" now signs the target user out everywhere, matching what an admin
  password reset already did.

## [1.0.0] - 2026-08-16

Initial release: a self-hosted household budget tracker for a home NAS.

### Added

- **CSV import** with built-in Canadian bank presets (TD Chequing/Debit, TD Visa,
  Scotiabank Chequing/Debit, Amex Canada), a preview-and-confirm step with an editable
  column mapping, copy-on-write profile forking, encoding detection, a versioned duplicate
  hash that survives overlapping exports, per-import undo, and a wizard that builds a
  profile for any other bank from a sample file.
- **Learning categorizer**: merchant rules plus a naive-Bayes classifier that trains on
  confirmed corrections, transfer detection for card payments, merchant renames with
  `manual > rename > raw` precedence, and a review queue of everything uncategorized or
  auto-guessed.
- **Budgets**, household and per-person, with monthly limits that carry forward until
  changed, category rollup, refunds netting against spend, and copy-from-previous-month.
- **Goals** with contributions, trailing-average pace, required monthly amount against a
  target date, and archiving.
- **Accounts, transactions and reports**: manual entries, bulk categorize/attribute/
  transfer actions, per-person attribution on joint accounts, cashflow trend, category
  breakdown, month-over-month comparison, top merchants, and CSV export.
- **Authentication and security**: argon2id passwords, a first-run setup wizard, optional
  TOTP two-factor with QR enrollment and single-use recovery codes, admin MFA reset,
  server-side sessions with sliding expiry, two-layer login rate limiting, an
  Origin-verified CSRF check on every mutating request, and a strict nonce-based CSP.
- **Backups**: scheduled and on-demand `VACUUM INTO` snapshots with retention, download
  from the browser, and a documented restore procedure.
- **Sharing packs**: export and import privacy-preserving merchant-rule and import-profile
  packs.
- **SimpleFIN connector** (optional, dormant until configured): claim-once setup token, an
  encrypted access URL, manual sync with overlap windows, and the same undo path as CSV.
- **Installers and operations**: Linux, Windows and Synology install scripts, a
  manual-only update script with automatic rollback, a Docker image that runs non-root on
  a read-only root filesystem, a container healthcheck, and a password-reset rescue tool.

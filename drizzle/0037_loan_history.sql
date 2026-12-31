-- v2.3.0. A balance somebody checked is a line in a loan's history, not the start of a new one.
--
-- Hand-maintained like every migration since 0000 (see 0013's header): the journal entry and the
-- src/db/schema.ts mirror travel with this file, and the statement separator never appears inside
-- a comment. Two new columns, each with a default that means what every existing row meant, so no
-- figure moves because of this file, and better names for some transactions.
--
-- after_balance: the payment came after the balance given for the same day, so it is not in that
-- balance. 0 is the rule there was until now: a balance holds everything dated on its day.
ALTER TABLE `loan_payments` ADD COLUMN `after_balance` integer NOT NULL DEFAULT 0 CHECK (`after_balance` IN (0, 1));
--> statement-breakpoint
-- leaves_out_interest: the figure is what a bank shows, without the interest that had built up since
-- it was last added, so that interest goes on and is added with the rest. 0 is the rule there was
-- until now: the figure is all that was owed that day.
ALTER TABLE `loan_anchors` ADD COLUMN `leaves_out_interest` integer NOT NULL DEFAULT 0 CHECK (`leaves_out_interest` IN (0, 1));
--> statement-breakpoint
-- A loan called "Loan to Riley" named its transactions "Repayment from Loan to Riley", and money
-- borrowed read as "Loan from". Only a name the app wrote itself, word for word, for a loan the
-- transaction is still on. The words are loanTransactionName's (src/lib/warranty/constants.ts).
WITH `named` AS (
	SELECT p.`txn_id`, w.`name`, w.`loan_direction` = 'lent' AS `lent`,
		CASE WHEN w.`name` LIKE 'Loan to %' THEN substr(w.`name`, 9) WHEN w.`name` LIKE 'Loan from %' THEN substr(w.`name`, 11) ELSE w.`name` END AS `other`
	FROM `loan_payments` p JOIN `warranty_items` w ON w.`id` = p.`item_id`
), `renamed` AS (
	SELECT t.`id`,
		CASE WHEN n.`lent` THEN CASE WHEN t.`amount_cents` > 0 THEN 'Repayment from ' ELSE 'Loan to ' END
			ELSE CASE WHEN t.`amount_cents` > 0 THEN 'Loan from ' ELSE 'Payment to ' END END || n.`name` AS `was`,
		CASE WHEN n.`lent` THEN CASE WHEN t.`amount_cents` > 0 THEN 'Repayment from ' ELSE 'Loan to ' END
			ELSE CASE WHEN t.`amount_cents` > 0 THEN 'Borrowed from ' ELSE 'Payment to ' END END || n.`other` AS `now`
	FROM `named` n JOIN `transactions` t ON t.`id` = n.`txn_id`
	WHERE t.`display_source` = 'loan'
)
UPDATE `transactions` SET `display_description` = (SELECT r.`now` FROM `renamed` r WHERE r.`id` = `transactions`.`id` AND r.`was` = `transactions`.`display_description`)
WHERE `display_source` = 'loan' AND EXISTS (SELECT 1 FROM `renamed` r WHERE r.`id` = `transactions`.`id` AND r.`was` = `transactions`.`display_description`);

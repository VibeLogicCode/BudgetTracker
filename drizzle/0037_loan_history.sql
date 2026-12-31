-- v2.3.0. A balance somebody checked is a line in a loan's history, not the start of a new one.
--
-- Hand-maintained like every migration since 0000 (see 0013's header): the journal entry and the
-- src/db/schema.ts mirror travel with this file, and the statement separator never appears inside
-- a comment. Two new columns, each with a default that means what every existing row meant, an end for
-- the rates that were cleared, so no figure moves because of this file, and better names for some
-- transactions.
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
-- A rate that was cleared on a loan was forgotten, though its months of interest stayed on the balance.
-- The history says so now: no interest from the day it was last added, or from the first rate on where
-- none ever was. What was filed for later days never charged anything, and would begin to.
INSERT INTO `loan_rate_history` (`item_id`, `effective_from`, `rate_bps`, `basis`, `created_at`)
SELECT w.`id`, coalesce((SELECT max(p.`period_end`) FROM `loan_postings` p WHERE p.`item_id` = w.`id` AND p.`kind` = 'posting'), min(r.`effective_from`)), 0, 'none', max(r.`created_at`)
FROM `warranty_items` w JOIN `loan_rate_history` r ON r.`item_id` = w.`id`
WHERE w.`interest_rate_basis` IS NULL
GROUP BY w.`id`;
--> statement-breakpoint
DELETE FROM `loan_rate_history` WHERE `id` IN (
	SELECT r.`id` FROM `loan_rate_history` r
	JOIN `warranty_items` w ON w.`id` = r.`item_id` AND w.`interest_rate_basis` IS NULL
	JOIN `loan_rate_history` e ON e.`id` = (SELECT max(n.`id`) FROM `loan_rate_history` n WHERE n.`item_id` = r.`item_id`)
	WHERE r.`id` <> e.`id` AND r.`effective_from` >= e.`effective_from`
);
--> statement-breakpoint
UPDATE `warranty_items` SET `interest_rate_bps` = 0, `interest_rate_basis` = 'none'
WHERE `interest_rate_basis` IS NULL AND `id` IN (SELECT `item_id` FROM `loan_rate_history`);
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

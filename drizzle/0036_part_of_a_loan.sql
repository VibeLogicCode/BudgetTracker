-- v2.1.0. A part of a transaction can be on a loan, and a part can follow its transaction's category.
--
-- Hand-maintained like every migration since 0000 (see 0013's header): the journal entry and the
-- src/db/schema.ts mirror travel with this file, and the statement separator never appears inside
-- a comment. No foreign-key pragma here; openDatabase() handles that around the whole pass.
--
-- transaction_splits.category_id stops being NOT NULL, which SQLite cannot alter, so the table is
-- rebuilt the way 0011 did it: a new table, every row copied with its id, the old one dropped, the
-- new one renamed, and both CHECKs, every foreign key and every index declared again. No other
-- table points at a part, and there is no trigger on the table.
--
-- category_id NULL means the part follows its transaction's own category, now and after any later
-- change of it. loan_item_id says which loan the part is a payment on; NULL is every part there was
-- until now, so no figure reads differently. Deleting the loan empties it.
CREATE TABLE `__new_transaction_splits` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`txn_id` integer NOT NULL REFERENCES `transactions`(`id`) ON DELETE CASCADE,
	`category_id` integer REFERENCES `categories`(`id`),
	`amount_cents` integer NOT NULL,
	`note` text,
	`created_at` text NOT NULL,
	`person_set` integer NOT NULL DEFAULT 0 CHECK (`person_set` IN (0, 1)),
	`attributed_user_id` integer REFERENCES `users`(`id`),
	`loan_item_id` integer REFERENCES `warranty_items`(`id`) ON DELETE SET NULL,
	CHECK (`amount_cents` <> 0)
);
--> statement-breakpoint
INSERT INTO `__new_transaction_splits` (`id`, `txn_id`, `category_id`, `amount_cents`, `note`, `created_at`, `person_set`, `attributed_user_id`)
SELECT `id`, `txn_id`, `category_id`, `amount_cents`, `note`, `created_at`, `person_set`, `attributed_user_id` FROM `transaction_splits`;
--> statement-breakpoint
DROP TABLE `transaction_splits`;
--> statement-breakpoint
ALTER TABLE `__new_transaction_splits` RENAME TO `transaction_splits`;
--> statement-breakpoint
CREATE INDEX `transaction_splits_txn_idx` ON `transaction_splits` (`txn_id`);
--> statement-breakpoint
CREATE INDEX `transaction_splits_category_idx` ON `transaction_splits` (`category_id`);
--> statement-breakpoint
CREATE INDEX `transaction_splits_person_idx` ON `transaction_splits` (`attributed_user_id`) WHERE `person_set` = 1;
--> statement-breakpoint
-- Few parts are on a loan, and every one of them is asked for by its loan.
CREATE INDEX `transaction_splits_loan_idx` ON `transaction_splits` (`loan_item_id`) WHERE `loan_item_id` IS NOT NULL;
--> statement-breakpoint
-- The names the app gave to a purchase on a loan the household owes read as if the loan were lent.
-- Only a name the app wrote itself, word for word, for a loan the purchase is still on.
UPDATE `transactions` SET `display_description` = 'Payment to ' || substr(`display_description`, length('Repayment from ') + 1)
WHERE `display_source` = 'loan' AND `amount_cents` < 0 AND EXISTS (
	SELECT 1 FROM `loan_payments` p JOIN `warranty_items` w ON w.`id` = p.`item_id`
	WHERE p.`txn_id` = `transactions`.`id` AND w.`loan_direction` = 'owed' AND `transactions`.`display_description` = 'Repayment from ' || w.`name`
);
--> statement-breakpoint
UPDATE `transactions` SET `display_description` = 'Loan from ' || substr(`display_description`, length('Loan to ') + 1)
WHERE `display_source` = 'loan' AND `amount_cents` > 0 AND EXISTS (
	SELECT 1 FROM `loan_payments` p JOIN `warranty_items` w ON w.`id` = p.`item_id`
	WHERE p.`txn_id` = `transactions`.`id` AND w.`loan_direction` = 'owed' AND `transactions`.`display_description` = 'Loan to ' || w.`name`
);

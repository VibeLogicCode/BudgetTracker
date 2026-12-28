-- v2.0.0. One memory per store, new names shown once in Review, and undo for every change.
--
-- Hand-maintained like every migration since 0000 (see 0013's header): the journal entry and the
-- src/db/schema.ts mirror travel with this file, and the statement separator never appears inside
-- a comment. No foreign-key pragma here; openDatabase() handles that around the whole pass.
--
-- transactions.new_store is 1 on a row a broad rule filed while nobody had settled its store yet,
-- so the row waits in Review with its category filled in. Rows already stored stay 0: what was
-- filed before this release is not brought back.
alter table transactions add column new_store integer not null default 0;
--> statement-breakpoint
drop index transactions_review_idx;
--> statement-breakpoint
-- Word for word the first terms of REVIEW_WHERE (src/lib/categorize/engine.ts), so the review
-- count keeps reading this index.
create index transactions_review_idx on transactions (date) where is_transfer = 0 and (category_id is null or categorization_source = 'bayes' or new_store = 1);
--> statement-breakpoint
-- How many purchases a person has moved away from the category this store files under. The second
-- one makes the store ask. -1 once somebody answered "Keep filing as", and the app then never
-- switches that store by itself again.
alter table merchant_rules add column corrections integer not null default 0;
--> statement-breakpoint
-- On an Always ask rule the app wrote itself: the category the store filed under before.
alter table merchant_rules add column switched_from integer references categories(id) on delete set null;
--> statement-breakpoint
-- The record of changes. undo_json holds what an undo puts back and is emptied after 15 minutes;
-- the row itself is kept 30 days (src/lib/changes.ts).
create table changes (
  id integer primary key autoincrement not null,
  user_id integer not null references users(id) on delete cascade,
  batch_id text,
  at text not null,
  kind text not null,
  label text not null,
  detail text not null default '',
  undo_json text,
  undone_at text
);
--> statement-breakpoint
create index changes_user_at_idx on changes (user_id, at);
--> statement-breakpoint
create table change_rows (
  change_id integer not null references changes(id) on delete cascade,
  txn_id integer not null references transactions(id) on delete cascade,
  primary key (change_id, txn_id)
);
--> statement-breakpoint
create index change_rows_txn_idx on change_rows (txn_id);
--> statement-breakpoint
-- The previous one-record undo lived in settings for 15 minutes per person. Nothing reads it now.
delete from settings where key like 'bulk\_undo:%' escape '\';

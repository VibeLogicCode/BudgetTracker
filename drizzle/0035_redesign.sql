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
-- 1 on a purchase that waited until a member who sees only their own filed it. It does not make its
-- store known to the household, so the adults' next purchase there is still shown once.
alter table transactions add column self_filed integer not null default 0;
--> statement-breakpoint
-- The category this purchase taught the guess, null when it taught nothing. Taking a filing back
-- takes back exactly this, whatever its store has been set to since.
alter table transactions add column trained_category_id integer references categories(id) on delete set null;
--> statement-breakpoint
-- Until now a purchase filed by hand taught its category, unless an Always ask rule covered it. A
-- split one is left at null: its parent row was stamped as filed by hand without teaching anything.
-- In doubt null is right, because taking back too much would cost other purchases what they taught.
update transactions set trained_category_id = category_id
where categorization_source = 'manual' and category_id is not null
  and not exists (select 1 from transaction_splits s where s.txn_id = transactions.id)
  and not exists (
    select 1 from merchant_rules r
    where r.rule_kind = 'always_ask' and r.disabled_at is null
      and (r.pattern = transactions.normalized_merchant or (r.match_type <> 'exact' and instr(transactions.normalized_merchant, r.pattern) > 0))
  );
--> statement-breakpoint
-- How many purchases a person has moved away from the category this store files under. The second
-- one makes the store ask. -1 once somebody answered "Keep filing as", and the app then never
-- switches that store by itself again.
alter table merchant_rules add column corrections integer not null default 0;
--> statement-breakpoint
-- On an Always ask rule the app wrote itself: the category the store filed under before.
alter table merchant_rules add column switched_from integer references categories(id) on delete set null;
--> statement-breakpoint
-- When a person last said what this rule does. Null on a rule nobody has said anything about since
-- this release; created_at stands in. It settles which of two decisions is the newer one when a
-- rename makes two stores one.
alter table merchant_rules add column decided_at text;
--> statement-breakpoint
-- The same count for a store that a broader rule files, which has no rule of its own to keep it on.
-- It belongs to that rule and goes with it, and it stops counting when the rule's category changes.
create table store_corrections (
  rule_id integer not null references merchant_rules(id) on delete cascade,
  store_key text not null,
  category_id integer not null references categories(id) on delete cascade,
  corrections integer not null,
  primary key (rule_id, store_key)
);
--> statement-breakpoint
create index store_corrections_store_idx on store_corrections (store_key);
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

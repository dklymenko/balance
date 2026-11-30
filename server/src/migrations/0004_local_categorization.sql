CREATE TABLE `categorization_model` (
	`id` integer PRIMARY KEY NOT NULL,
	`model` text,
	`memory` text,
	`threshold` real,
	`metrics` text,
	`rows_used` integer DEFAULT 0 NOT NULL,
	`trained_at` text,
	`status` text DEFAULT 'untrained' NOT NULL,
	`dirty_count` integer DEFAULT 0 NOT NULL,
	`last_error` text
);
--> statement-breakpoint
CREATE TABLE `transaction_rules` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`uuid` text NOT NULL,
	`priority` integer DEFAULT 0 NOT NULL,
	`name` text DEFAULT '' NOT NULL,
	`desc_contains` text,
	`desc_starts_with` text,
	`desc_equals` text,
	`amount_min_cents` integer,
	`amount_max_cents` integer,
	`direction` text,
	`account_id` integer,
	`set_category_id` integer,
	`set_label_ids` text DEFAULT '[]' NOT NULL,
	`rename` text,
	`enabled` integer DEFAULT true NOT NULL,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	FOREIGN KEY (`account_id`) REFERENCES `accounts`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`set_category_id`) REFERENCES `categories`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `transaction_rules_uuid_unique` ON `transaction_rules` (`uuid`);--> statement-breakpoint
CREATE INDEX `transaction_rules_priority_idx` ON `transaction_rules` (`priority`);--> statement-breakpoint
ALTER TABLE `transactions` ADD `category_source` text;

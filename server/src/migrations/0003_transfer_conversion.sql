CREATE TABLE `transfer_match_dismissals` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`transaction_a_id` integer NOT NULL,
	`transaction_b_id` integer NOT NULL,
	`dismissed_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	FOREIGN KEY (`transaction_a_id`) REFERENCES `transactions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`transaction_b_id`) REFERENCES `transactions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `transfer_match_dismissals_pair_unique` ON `transfer_match_dismissals` (`transaction_a_id`,`transaction_b_id`);--> statement-breakpoint
CREATE INDEX `transfer_match_dismissals_b_idx` ON `transfer_match_dismissals` (`transaction_b_id`);--> statement-breakpoint
ALTER TABLE `transactions` ADD `transfer_created_by_convert` integer DEFAULT false NOT NULL;

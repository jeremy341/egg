CREATE TABLE IF NOT EXISTS `login_links` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`token_hash` text NOT NULL,
	`created_by` text NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer DEFAULT (strftime('%s','now') * 1000 + 900000) NOT NULL,
	`used_at` integer,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `login_links_token_hash_unique` ON `login_links` (`token_hash`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `login_links_user_created_idx` ON `login_links` (`user_id`,`created_at`);

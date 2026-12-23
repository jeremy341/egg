CREATE TABLE IF NOT EXISTS `signup_invites` (
	`id` text PRIMARY KEY NOT NULL,
	`email` text NOT NULL,
	`token_hash` text NOT NULL,
	`created_by` text,
	`created_at` integer NOT NULL,
	`expires_at` integer DEFAULT (strftime('%s','now') * 1000 + 604800000) NOT NULL,
	`used_at` integer,
	`used_by` text,
	FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`used_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `signup_invites_token_hash_unique` ON `signup_invites` (`token_hash`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `signup_invites_email_created_idx` ON `signup_invites` (`email`,`created_at`);

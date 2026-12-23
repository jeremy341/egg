CREATE TABLE IF NOT EXISTS `email_login_codes` (
	`id` text PRIMARY KEY NOT NULL,
	`email` text NOT NULL,
	`code_hash` text NOT NULL,
	`expires_at` integer NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	`used_at` integer
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `email_login_codes_email_idx` ON `email_login_codes` (`email`,`created_at`);

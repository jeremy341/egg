CREATE TABLE IF NOT EXISTS `org_scim_tokens` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL,
	`prefix` text NOT NULL,
	`hash` text NOT NULL,
	`created_by` text NOT NULL,
	`created_at` integer NOT NULL,
	`last_used_at` integer,
	`revoked_at` integer,
	FOREIGN KEY (`org_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `org_scim_tokens_hash_idx` ON `org_scim_tokens` (`hash`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `org_scim_tokens_org_idx` ON `org_scim_tokens` (`org_id`);

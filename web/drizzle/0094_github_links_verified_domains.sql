CREATE TABLE `__new_github_installations` (
	`id` integer NOT NULL,
	`user_id` text NOT NULL,
	`account_login` text NOT NULL,
	`account_type` text NOT NULL,
	`github_user_id` integer,
	`github_login` text,
	`own_account` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`id`, `user_id`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `__new_github_installations`(`id`, `user_id`, `account_login`, `account_type`, `created_at`) SELECT `id`, `user_id`, `account_login`, `account_type`, `created_at` FROM `github_installations`;
--> statement-breakpoint
DROP TABLE `github_installations`;
--> statement-breakpoint
ALTER TABLE `__new_github_installations` RENAME TO `github_installations`;
--> statement-breakpoint
ALTER TABLE `domains` ADD `verified_at` integer;
--> statement-breakpoint
UPDATE `domains` SET `verified_at` = `updated_at` WHERE `status` <> 'pending';

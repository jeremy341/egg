CREATE TABLE `org_domains` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL,
	`domain` text NOT NULL,
	`token` text NOT NULL,
	`created_at` integer NOT NULL,
	`verified_at` integer,
	`last_checked_at` integer,
	FOREIGN KEY (`org_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `org_domains_org_domain_idx` ON `org_domains` (`org_id`,`domain`);
--> statement-breakpoint
CREATE UNIQUE INDEX `org_domains_verified_idx` ON `org_domains` (`domain`) WHERE `verified_at` IS NOT NULL;
--> statement-breakpoint
ALTER TABLE `organizations` ADD `require_sso` integer DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE `sessions` ADD `via_oidc` integer DEFAULT false NOT NULL;

ALTER TABLE `oauth_grants` ADD `org_manage` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `oauth_tokens` ADD `org_manage` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `oauth_refresh_tokens` ADD `org_manage` integer DEFAULT false NOT NULL;

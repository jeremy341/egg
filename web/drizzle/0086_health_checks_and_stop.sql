ALTER TABLE `projects` ADD `health_timeout_seconds` integer DEFAULT 3 NOT NULL;--> statement-breakpoint
ALTER TABLE `projects` ADD `health_interval_seconds` integer;--> statement-breakpoint
ALTER TABLE `projects` ADD `health_deploy_interval_seconds` integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE `projects` ADD `health_deploy_wait_seconds` integer DEFAULT 45 NOT NULL;--> statement-breakpoint
ALTER TABLE `projects` ADD `health_checked_at` integer;--> statement-breakpoint
ALTER TABLE `projects` ADD `stopped_at` integer;

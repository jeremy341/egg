ALTER TABLE `servers` ADD `monitor_failures` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `servers` ADD `unreachable_since` integer;

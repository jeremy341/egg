CREATE TABLE IF NOT EXISTS `backup_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`started_at` integer NOT NULL,
	`finished_at` integer,
	`ok` integer DEFAULT false NOT NULL,
	`remote_ok` integer DEFAULT true NOT NULL,
	`file` text,
	`bytes` integer DEFAULT 0 NOT NULL,
	`error` text
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `backup_runs_started_idx` ON `backup_runs` (`started_at`);

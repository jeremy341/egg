CREATE TABLE `database_offsite_purges` (
	`database_id` text PRIMARY KEY NOT NULL,
	`had_offsite` integer NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`last_error` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
-- A trigger, so a database removed by a cascade (account or server deletion) is queued too.
CREATE TRIGGER `databases_offsite_purge` AFTER DELETE ON `databases`
BEGIN
	INSERT OR IGNORE INTO `database_offsite_purges` (`database_id`, `had_offsite`, `created_at`)
	VALUES (OLD.`id`, OLD.`offsite_backups`, unixepoch() * 1000);
END;

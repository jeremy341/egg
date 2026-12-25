CREATE TABLE `databases` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`server_id` text NOT NULL,
	`project_id` text,
	`name` text NOT NULL,
	`engine` text NOT NULL,
	`version` text NOT NULL,
	`password_enc` text NOT NULL,
	`host_port` integer NOT NULL,
	`env_name` text NOT NULL,
	`backup_hour` integer,
	`backup_keep` integer DEFAULT 7 NOT NULL,
	`state` text DEFAULT 'creating' NOT NULL,
	`last_error` text,
	`stopped_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`server_id`) REFERENCES `servers`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `databases_server_name_idx` ON `databases` (`server_id`,`name`);--> statement-breakpoint
CREATE UNIQUE INDEX `databases_server_port_idx` ON `databases` (`server_id`,`host_port`);--> statement-breakpoint
CREATE INDEX `databases_project_idx` ON `databases` (`project_id`);--> statement-breakpoint
CREATE INDEX `databases_user_idx` ON `databases` (`user_id`);

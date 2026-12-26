CREATE TABLE `org_member_resource_quotas` (
	`org_id` text NOT NULL,
	`user_id` text NOT NULL,
	`cpu_cores` real,
	`memory_limit_mb` integer,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`org_id`, `user_id`),
	FOREIGN KEY (`org_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);

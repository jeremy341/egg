CREATE TABLE IF NOT EXISTS `public_oauth_clients` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`redirect_uris` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `oauth_codes` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`client_id` text NOT NULL,
	`scopes` text NOT NULL,
	`redirect_uri` text NOT NULL,
	`state` text,
	`code_challenge` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`client_id`) REFERENCES `public_oauth_clients`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `oauth_codes_user_idx` ON `oauth_codes` (`user_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `oauth_codes_client_idx` ON `oauth_codes` (`client_id`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `scheduled_job_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`job_id` text NOT NULL,
	`invocation_id` text NOT NULL,
	`started_at` integer,
	`ended_at` integer,
	`state` text NOT NULL,
	`exit_code` integer,
	`exit_status` text,
	`cancel_requested_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`job_id`) REFERENCES `scheduled_jobs`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `scheduled_job_runs_invocation_idx` ON `scheduled_job_runs` (`job_id`,`invocation_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `scheduled_job_runs_job_started_idx` ON `scheduled_job_runs` (`job_id`,`started_at`);
--> statement-breakpoint
ALTER TABLE `project_samples` ADD `deployment_id` text REFERENCES `deployments`(`id`) ON DELETE SET NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `project_samples_deployment_at_idx` ON `project_samples` (`deployment_id`,`at`);
--> statement-breakpoint
ALTER TABLE `scheduled_jobs` ADD `steps` text DEFAULT '[]' NOT NULL;
--> statement-breakpoint
ALTER TABLE `scheduled_jobs` ADD `time_zone` text DEFAULT 'UTC' NOT NULL;
--> statement-breakpoint
ALTER TABLE `alert_rules` ADD `name` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `alert_rules` ADD `hold_seconds` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `alert_rules` ADD `resolve_seconds` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `alert_rules` ADD `enabled` integer DEFAULT true NOT NULL;
--> statement-breakpoint
ALTER TABLE `alert_rules` ADD `breach_started_at` integer;
--> statement-breakpoint
ALTER TABLE `alert_rules` ADD `recovered_at` integer;
--> statement-breakpoint
ALTER TABLE `alert_rules` ADD `fired_at` integer;
--> statement-breakpoint
ALTER TABLE `alert_rules` ADD `muted_fire` integer DEFAULT false NOT NULL;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `config_security_findings` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`kind` text NOT NULL,
	`fingerprint` text NOT NULL,
	`severity` text NOT NULL,
	`detail` text NOT NULL,
	`status` text DEFAULT 'open' NOT NULL,
	`first_seen_at` integer NOT NULL,
	`last_seen_at` integer NOT NULL,
	`resolved_at` integer,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `config_findings_project_kind_fp_idx` ON `config_security_findings` (`project_id`,`kind`,`fingerprint`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `config_findings_project_idx` ON `config_security_findings` (`project_id`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `crash_events` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`group_key` text NOT NULL,
	`kind` text NOT NULL,
	`result` text,
	`exit_code` integer,
	`exit_signal` integer,
	`signature` text NOT NULL,
	`output` text DEFAULT '' NOT NULL,
	`output_truncated` integer DEFAULT false NOT NULL,
	`restarts` integer,
	`release_id` text,
	`count` integer DEFAULT 1 NOT NULL,
	`first_seen_at` integer NOT NULL,
	`last_seen_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `crash_events_project_group_idx` ON `crash_events` (`project_id`,`group_key`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `crash_events_project_last_seen_idx` ON `crash_events` (`project_id`,`last_seen_at`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `notification_destinations` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`name` text NOT NULL,
	`kind` text NOT NULL,
	`target_enc` text NOT NULL,
	`host` text NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `notification_destinations_user_idx` ON `notification_destinations` (`user_id`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `project_notification_routes` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`destination_id` text NOT NULL,
	`events` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`destination_id`) REFERENCES `notification_destinations`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `project_notification_routes_idx` ON `project_notification_routes` (`project_id`,`destination_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `project_notification_routes_destination_idx` ON `project_notification_routes` (`destination_id`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `notification_deliveries` (
	`id` text PRIMARY KEY NOT NULL,
	`destination_id` text NOT NULL,
	`project_id` text,
	`event` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`last_error_code` text,
	`created_at` integer NOT NULL,
	`finished_at` integer,
	FOREIGN KEY (`destination_id`) REFERENCES `notification_destinations`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `notification_deliveries_destination_idx` ON `notification_deliveries` (`destination_id`,`created_at`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `notification_deliveries_project_idx` ON `notification_deliveries` (`project_id`,`created_at`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `project_registry_credentials` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`registry` text NOT NULL,
	`username` text NOT NULL,
	`secret_enc` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `project_registry_credentials_project_registry_idx` ON `project_registry_credentials` (`project_id`,`registry`);
--> statement-breakpoint
ALTER TABLE `projects` ADD `docker_target_stage` text;
--> statement-breakpoint
ALTER TABLE `projects` ADD `build_args` text;
--> statement-breakpoint
ALTER TABLE `projects` ADD `watch_paths_include` text DEFAULT '[]' NOT NULL;
--> statement-breakpoint
ALTER TABLE `projects` ADD `watch_paths_exclude` text DEFAULT '[]' NOT NULL;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `image_scan_findings` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`image_ref` text NOT NULL,
	`deployment_id` text,
	`critical_count` integer DEFAULT 0 NOT NULL,
	`high_count` integer DEFAULT 0 NOT NULL,
	`medium_count` integer DEFAULT 0 NOT NULL,
	`low_count` integer DEFAULT 0 NOT NULL,
	`unknown_count` integer DEFAULT 0 NOT NULL,
	`report_json` text,
	`scanner` text DEFAULT 'trivy' NOT NULL,
	`scanned_at` integer NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`deployment_id`) REFERENCES `deployments`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `image_scan_findings_project_idx` ON `image_scan_findings` (`project_id`,`scanned_at`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `instance_flags` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL,
	`updated_at` integer NOT NULL,
	`updated_by` text,
	FOREIGN KEY (`updated_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `project_resource_limits` (
	`project_id` text PRIMARY KEY NOT NULL,
	`cpu_cores` real,
	`memory_limit_mb` integer,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `smtp_settings` (
	`id` text PRIMARY KEY NOT NULL,
	`host` text NOT NULL,
	`port` integer DEFAULT 587 NOT NULL,
	`username` text,
	`password_enc` text,
	`from_address` text NOT NULL,
	`secure` integer DEFAULT true NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `status_page_collections` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`status_key` text,
	`name` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `status_page_collections_key_idx` ON `status_page_collections` (`status_key`) WHERE `status_key` is not null;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `status_page_collections_user_idx` ON `status_page_collections` (`user_id`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `status_page_collection_members` (
	`collection_id` text NOT NULL,
	`project_id` text NOT NULL,
	`position` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`collection_id`) REFERENCES `status_page_collections`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `status_page_collection_members_idx` ON `status_page_collection_members` (`collection_id`,`project_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `status_page_collection_members_project_idx` ON `status_page_collection_members` (`project_id`);
--> statement-breakpoint
ALTER TABLE `api_tokens` ADD `project_ids` text DEFAULT '[]' NOT NULL;
--> statement-breakpoint
ALTER TABLE `projects` ADD `prebuilt_image` text;

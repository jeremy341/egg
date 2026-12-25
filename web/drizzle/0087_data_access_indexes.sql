CREATE INDEX `jobs_deployment_idx` ON `jobs` (`deployment_id`);--> statement-breakpoint
CREATE INDEX `audit_log_user_at_idx` ON `audit_log` (`user_id`,`at`);
--> statement-breakpoint
CREATE INDEX `image_scan_findings_deployment_idx` ON `image_scan_findings` (`deployment_id`);
--> statement-breakpoint
CREATE INDEX `deployments_project_state_idx` ON `deployments` (`project_id`,`state`,`created_at`);

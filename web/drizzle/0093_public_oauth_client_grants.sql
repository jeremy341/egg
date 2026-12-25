ALTER TABLE `public_oauth_clients` ADD `granted_at` integer;
--> statement-breakpoint
UPDATE `public_oauth_clients` SET `granted_at` = `created_at` WHERE `id` IN (SELECT `target` FROM `audit_log` WHERE `action` = 'oauth.grant' AND `target` IS NOT NULL);

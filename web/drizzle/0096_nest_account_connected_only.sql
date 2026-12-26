-- A server that never connected no longer reserves a Nest username for the whole instance.
DROP INDEX `servers_nest_host_idx`;
--> statement-breakpoint
CREATE UNIQUE INDEX `servers_nest_host_idx` ON `servers` (`host`,`nest_username`) WHERE `host_key_fingerprint` IS NOT NULL;

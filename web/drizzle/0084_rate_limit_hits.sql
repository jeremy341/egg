CREATE TABLE IF NOT EXISTS `rate_limit_hits` (
	`bucket` text NOT NULL,
	`key_hash` text NOT NULL,
	`window_start` integer NOT NULL,
	`count` integer NOT NULL,
	PRIMARY KEY (`bucket`, `key_hash`, `window_start`)
);

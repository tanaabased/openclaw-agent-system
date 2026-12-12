CREATE TABLE `checkout_custody` (
	`path` text PRIMARY KEY,
	`agent` text NOT NULL,
	`owner` text NOT NULL,
	`kind` text NOT NULL
);

-- The owner's own icon of a stack (Docker app): the picture, its kind as read from its bytes, and its sha256.
CREATE TABLE IF NOT EXISTS `stack_icon` (
	`stack_id` text PRIMARY KEY NOT NULL,
	`bytes` blob NOT NULL,
	`kind` text NOT NULL,
	`hash` text NOT NULL,
	`updated_at` integer NOT NULL
);

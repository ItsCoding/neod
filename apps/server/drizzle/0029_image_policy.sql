-- ===== Docker image update policy =====
-- The default policy (off, notify, auto) and its maintenance window are in the `setting` table (key `imageUpdatePolicy`).
-- stack_image_policy: a stack's own choice, keyed by the stack id; a stack without a row follows the default.
-- image_policy_run: what the policy did (an automatic pull and redeploy, or why it did not): the history the page shows.
-- `remote_digest` is the digest of the update that was acted on, so the same update is never acted on twice for a stack.
CREATE TABLE IF NOT EXISTS `stack_image_policy` (
	`stack_id` text PRIMARY KEY NOT NULL,
	`mode` text NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `image_policy_run` (
	`id` text PRIMARY KEY NOT NULL,
	`at` integer NOT NULL,
	`stack` text NOT NULL,
	`ref` text NOT NULL,
	`remote_digest` text,
	`result` text NOT NULL,
	`detail` text DEFAULT '' NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `image_policy_run_at_idx` ON `image_policy_run` (`at`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `image_policy_run_seen_idx` ON `image_policy_run` (`stack`, `ref`, `remote_digest`);

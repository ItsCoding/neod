-- ===== 3.4: git sources (deploy key, polling, webhooks) =====
-- stack_git: one row per git stack. `hook_id` is the unguessable part of the webhook URL (22 base64url characters).
-- The deploy key's private part is sealed as `stack/<id>/deploy-key`, the webhook secret as `stack/<id>/webhook-secret`;
-- only the public key and its fingerprint are here. `last_head` is the commit a poll or webhook last asked a deploy for.
CREATE TABLE `stack_git` (
	`stack_id` text PRIMARY KEY NOT NULL,
	`hook_id` text NOT NULL,
	`last_head` text,
	`last_check_at` integer,
	`last_error` text,
	`fail_count` integer DEFAULT 0 NOT NULL,
	`last_delivery_at` integer,
	`deploy_key_public` text,
	`deploy_key_fp` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `stack_git_hook_id_unique` ON `stack_git` (`hook_id`);
--> statement-breakpoint
-- webhook_delivery: delivery ids seen per hook (a repeat is not deployed twice); rows are pruned after 7 days.
CREATE TABLE `webhook_delivery` (
	`hook_id` text NOT NULL,
	`delivery_id` text NOT NULL,
	`at` integer NOT NULL,
	PRIMARY KEY(`hook_id`, `delivery_id`)
);

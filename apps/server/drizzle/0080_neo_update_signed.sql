-- Signed self-update (spec 3.7): where a run came from, its channel, the key that signed it and why it ended as it did; and the
-- signed manifest and signature that come with an upload or a download of the feed.
ALTER TABLE `neo_update` ADD COLUMN `source` text;
--> statement-breakpoint
ALTER TABLE `neo_update` ADD COLUMN `channel` text;
--> statement-breakpoint
ALTER TABLE `neo_update` ADD COLUMN `signed_by` text;
--> statement-breakpoint
ALTER TABLE `neo_update` ADD COLUMN `reason` text;
--> statement-breakpoint
ALTER TABLE `neo_update_upload` ADD COLUMN `source` text DEFAULT 'upload' NOT NULL;
--> statement-breakpoint
ALTER TABLE `neo_update_upload` ADD COLUMN `manifest` text;
--> statement-breakpoint
ALTER TABLE `neo_update_upload` ADD COLUMN `signature` text;

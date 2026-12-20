-- ===== Assistant app builder: an image project can be an app =====
-- `folder`: where the project's files are (null: `<NEO_STACKS_ROOT>/.images/<name>`, the place of every project before apps).
-- `app_template`: the template an app was made from (`static`, `fullstack`, `api`, `blank`); null: not an app.
-- `app_state`: `local` or `offloaded` (the files and their history are on the offload share, see apps/server/src/apps/offload.ts).
-- `offload_share`: the share an offloaded app's archive is on (null while the app is local); kept here, not read from the
-- settings, because the owner may point the offload at another share while an app is away.
-- `last_activity_at`: epoch ms of the last app tool, container_exec or file call on the app (the idle stop of its dev stack reads it).
-- Written so that it does not depend on 0059 (the sign-in migration): it only adds columns to a table of 0045.
ALTER TABLE `image_project` ADD `folder` text;--> statement-breakpoint
ALTER TABLE `image_project` ADD `app_template` text;--> statement-breakpoint
ALTER TABLE `image_project` ADD `app_state` text DEFAULT 'local' NOT NULL;--> statement-breakpoint
ALTER TABLE `image_project` ADD `offload_share` text;--> statement-breakpoint
ALTER TABLE `image_project` ADD `last_activity_at` integer;

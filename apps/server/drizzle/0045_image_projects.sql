-- ===== Image projects: local image builds =====
-- image_project: a folder under <NEO_STACKS_ROOT>/.images/<name>/ with a Dockerfile that neo builds into local/<name>:b<N> and
-- local/<name>:latest. `dockerfile` is a path relative to the folder; `build_args` is a JSON object of plain values (never
-- secrets). Times are epoch milliseconds.
-- image_build: one row per build of a project. `number` counts per project; `state` is queued / running / succeeded / failed /
-- cancelled / removed (removed: the tag was dropped by retention). `image_id` is the id of the built image, `size_bytes` its size.
-- `files_commit` is the commit of the project's files in NEO_STACKS_STATE/.images/<project id>/files.git; `files_note` says why
-- the files were not versioned. `job_id` is the image.build job; `error` is the last useful line of a failed build.
CREATE TABLE IF NOT EXISTS `image_project` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`dockerfile` text NOT NULL DEFAULT 'Dockerfile',
	`build_args` text NOT NULL DEFAULT '{}',
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `image_project_name_unique` ON `image_project` (`name`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `image_build` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`number` integer NOT NULL,
	`state` text NOT NULL,
	`started_at` integer,
	`finished_at` integer,
	`image_id` text,
	`size_bytes` integer,
	`files_commit` text,
	`files_note` text,
	`job_id` text,
	`error` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `image_build_project_number_unique` ON `image_build` (`project_id`, `number`);

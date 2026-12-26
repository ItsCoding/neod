-- Memory: pages. No column here holds a byte of a paragraph, a fact or a title: a paragraph's text and links are sealed in
-- `sealed` with the key `memory/pages/<project>` of the secret store, a page's title is its note's, a flag holds a hash.
-- A page is a note (`note_id`); `project_id` set: the page of that project, else a topic page, `made_by` the project whose
-- run made it. No reference from a page to its project: when the project goes, its note is moved or deleted first, and that
-- needs the row. `title_hash`: the hash of the title neod gave the note, to know a title the owner changed. `rev` counts up
-- with every change. `gone_at`: the note was deleted for good, and is not made again.
-- A paragraph shows while every fact of its current `version` holds; `written_by`: `run`, or `assistant`. Older versions
-- are kept in `memory_paragraph_version`, the facts of every version in `memory_paragraph_fact`. No reference to a fact:
-- a missing one hides the paragraph. `dropped_at`: a run took it out; it is kept, with its versions, and not read.
-- `again_at`: the facts of a dropped one were offered to a run again. `missed`: how often the facts of a hidden one were
-- offered and not written; `missed_mark`: a hash of the facts offered then, so that a change of them counts anew.
CREATE TABLE IF NOT EXISTS `memory_page` (
	`id` text PRIMARY KEY NOT NULL,
	`note_id` text NOT NULL,
	`kind` text NOT NULL,
	`project_id` text,
	`made_by` text,
	`title_hash` text,
	`rev` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	`gone_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `memory_page_note_unique` ON `memory_page` (`note_id`);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `memory_page_project_unique` ON `memory_page` (`project_id`) WHERE `kind` = 'project';
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `memory_paragraph` (
	`id` text PRIMARY KEY NOT NULL,
	`page_id` text NOT NULL REFERENCES `memory_page`(`id`) ON DELETE cascade,
	`project_id` text NOT NULL REFERENCES `memory_project`(`id`) ON DELETE cascade,
	`sealed` blob NOT NULL,
	`level` text NOT NULL,
	`written_by` text DEFAULT 'run' NOT NULL,
	`version` integer DEFAULT 1 NOT NULL,
	`run_id` text,
	`created_at` integer NOT NULL,
	`changed_at` integer NOT NULL,
	`inserted_at` integer,
	`dropped_at` integer,
	`again_at` integer,
	`missed` integer DEFAULT 0 NOT NULL,
	`missed_mark` text
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `memory_paragraph_page_idx` ON `memory_paragraph` (`page_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `memory_paragraph_project_idx` ON `memory_paragraph` (`project_id`);
--> statement-breakpoint
-- Which project every paragraph ever made came from, ids only. It outlives the paragraph: a block the owner took over with
-- "Edit" still names it (`from`) after its facts are gone, and "delete them too" has to find that block then.
CREATE TABLE IF NOT EXISTS `memory_paragraph_origin` (
	`paragraph_id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL REFERENCES `memory_project`(`id`) ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `memory_paragraph_origin_project_idx` ON `memory_paragraph_origin` (`project_id`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `memory_paragraph_off` (
	`page_id` text NOT NULL REFERENCES `memory_page`(`id`) ON DELETE cascade,
	`paragraph_id` text NOT NULL,
	`fact_id` text NOT NULL,
	`project_id` text NOT NULL REFERENCES `memory_project`(`id`) ON DELETE cascade,
	`mark` text NOT NULL,
	`standing` integer DEFAULT 0 NOT NULL,
	`at` integer NOT NULL,
	PRIMARY KEY(`page_id`, `paragraph_id`, `fact_id`)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `memory_paragraph_off_project_idx` ON `memory_paragraph_off` (`project_id`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `memory_paragraph_version` (
	`paragraph_id` text NOT NULL REFERENCES `memory_paragraph`(`id`) ON DELETE cascade,
	`n` integer NOT NULL,
	`sealed` blob NOT NULL,
	`level` text NOT NULL,
	`written_by` text DEFAULT 'run' NOT NULL,
	`run_id` text,
	`at` integer NOT NULL,
	PRIMARY KEY(`paragraph_id`, `n`)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `memory_paragraph_fact` (
	`paragraph_id` text NOT NULL REFERENCES `memory_paragraph`(`id`) ON DELETE cascade,
	`version` integer NOT NULL,
	`n` integer NOT NULL,
	`fact_id` text NOT NULL,
	PRIMARY KEY(`paragraph_id`, `version`, `n`)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `memory_paragraph_fact_fact_idx` ON `memory_paragraph_fact` (`fact_id`);
--> statement-breakpoint
-- A night's run. `batch_id`: the batch at Anthropic; `batch_removed_at`: when it was deleted there.
CREATE TABLE IF NOT EXISTS `memory_run` (
	`id` text PRIMARY KEY NOT NULL,
	`state` text NOT NULL,
	`started_at` integer NOT NULL,
	`ended_at` integer,
	`pages` integer DEFAULT 0 NOT NULL,
	`paragraphs` integer DEFAULT 0 NOT NULL,
	`cost_micros` integer DEFAULT 0 NOT NULL,
	`reason` text,
	`batch_id` text,
	`batch_removed_at` integer
);
--> statement-breakpoint
-- One request of a run. `worst_micros` counts against the month's limit until `applied_at` is set. `cursor_at`,
-- `cursor_fact`: how far the project is read once this request is applied. A deleted project leaves its requests, without
-- its id: the month's limit still counts them, and their batch is still known.
CREATE TABLE IF NOT EXISTS `memory_run_request` (
	`custom_id` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL REFERENCES `memory_run`(`id`) ON DELETE cascade,
	`kind` text NOT NULL,
	`project_id` text REFERENCES `memory_project`(`id`) ON DELETE set null,
	`page_id` text,
	`model` text NOT NULL,
	`worst_micros` integer NOT NULL,
	`cursor_at` integer,
	`cursor_fact` text,
	`applied_at` integer
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `memory_run_request_run_idx` ON `memory_run_request` (`run_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `memory_run_request_project_idx` ON `memory_run_request` (`project_id`);
--> statement-breakpoint
-- What the numbers of a request stand for (`kind`: `fact`, `paragraph`, `page`), to read the answer after a restart;
-- `version`: the paragraph's when it was sent. `forget` and `again`: paragraphs to tidy up once the answer is applied.
CREATE TABLE IF NOT EXISTS `memory_run_source` (
	`custom_id` text NOT NULL REFERENCES `memory_run_request`(`custom_id`) ON DELETE cascade,
	`kind` text NOT NULL,
	`n` integer NOT NULL,
	`ref` text NOT NULL,
	`version` integer,
	`mark` text,
	PRIMARY KEY(`custom_id`, `kind`, `n`)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `memory_page_cursor` (
	`project_id` text PRIMARY KEY NOT NULL REFERENCES `memory_project`(`id`) ON DELETE cascade,
	`at` integer NOT NULL,
	`fact_id` text NOT NULL
);
--> statement-breakpoint
-- The owner's paragraph with this hash disagrees with this fact. `right_at`: the owner says their sentence is right.
CREATE TABLE IF NOT EXISTS `memory_flag` (
	`id` text PRIMARY KEY NOT NULL,
	`page_id` text NOT NULL REFERENCES `memory_page`(`id`) ON DELETE cascade,
	`project_id` text NOT NULL REFERENCES `memory_project`(`id`) ON DELETE cascade,
	`text_hash` text NOT NULL,
	`fact_id` text NOT NULL,
	`found_at` integer NOT NULL,
	`right_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `memory_flag_unique` ON `memory_flag` (`page_id`, `text_hash`, `fact_id`);
--> statement-breakpoint
-- The weekly check's list: ids only.
CREATE TABLE IF NOT EXISTS `memory_check_item` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`ref` text NOT NULL,
	`ref2` text DEFAULT '' NOT NULL,
	`found_at` integer NOT NULL,
	`dismissed_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `memory_check_item_unique` ON `memory_check_item` (`kind`, `ref`, `ref2`);
--> statement-breakpoint
-- Where a dot of the map stands, so that it stays there.
CREATE TABLE IF NOT EXISTS `memory_map_place` (
	`kind` text NOT NULL,
	`ref` text NOT NULL,
	`project_id` text REFERENCES `memory_project`(`id`) ON DELETE cascade,
	`x` real NOT NULL,
	`y` real NOT NULL,
	PRIMARY KEY(`kind`, `ref`)
);

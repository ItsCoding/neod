-- ===== 4.2b: NAS shares over NFS =====
-- nas_mount: the shares neo wants mounted. `spec` is the NfsMountSpec json (name, server, export, version, readOnly),
-- `purposes` a json array of "iso" | "backups" | "docker". The mount units themselves are written by neo-helper; this
-- table is the desired state that the storage service reconciles them to.
CREATE TABLE `nas_mount` (
	`name` text PRIMARY KEY NOT NULL,
	`spec` text NOT NULL,
	`purposes` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);

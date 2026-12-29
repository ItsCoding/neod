import type {
	AutoUpdateOverrides,
	CatalogApp,
	CatalogSource,
	FirstStart,
	HeldPart,
	HistoryNas,
	ImageFormat,
	ImageOrigin,
	LanDeviceKind,
	MapKind,
	MemoryAnswer,
	MemoryFactKind,
	MemoryFactLevel,
	MemoryFactOrigin,
	MemoryFactState,
	MemoryNoteWhy,
	MemoryPageKind,
	MemoryPageWriter,
	MemoryRunReason,
	MemoryRunState,
	Network,
	PasswordRefusal,
	RunStep,
	SafetyRef,
	SpeedtestPoints,
	SpeedtestScores,
	SpeedtestStatus,
	SpeedtestTrigger,
	SudoCheck,
} from "@neo/shared";
import { sql } from "drizzle-orm";
import {
	type AnySQLiteColumn,
	blob,
	foreignKey,
	index,
	integer,
	primaryKey,
	real,
	sqliteTable,
	text,
	uniqueIndex,
} from "drizzle-orm/sqlite-core";

export const owner = sqliteTable("owner", {
	id: text("id").primaryKey(),
	passwordHash: text("password_hash").notNull(),
	/** The active TOTP secret, sealed (AAD `owner-totp`). TOTP is on when this and `totpEnabledAt` are set. */
	totpSecretEnc: text("totp_secret_enc"),
	totpEnabledAt: integer("totp_enabled_at"),
	/** The secret of a setup `totp.confirm` has not accepted yet, sealed (AAD `owner-totp-pending`). */
	totpPendingEnc: text("totp_pending_enc"),
	/** The newest time step a code was accepted for. */
	totpLastStep: integer("totp_last_step"),
	createdAt: integer("created_at").notNull(),
	/** Passkeys, account setting: password and code are off on every network while a passkey works (spec 2026-12-13, 3.2). */
	passwordless: integer("passwordless", { mode: "boolean" })
		.notNull()
		.default(false),
	/** Passkeys, account setting: a passkey sign-in and a confirm by passkey also ask for the 2FA code. */
	codeWithPasskey: integer("code_with_passkey", { mode: "boolean" })
		.notNull()
		.default(false),
});

/** The owner's passkeys (WebAuthn credentials). The public key only, never a private key. */
export const passkey = sqliteTable(
	"passkey",
	{
		id: text("id").primaryKey(),
		/** The authenticator's credential id, base64url. */
		credentialId: text("credential_id").notNull(),
		/** The COSE public key. */
		publicKey: blob("public_key", { mode: "buffer" }).notNull(),
		counter: integer("counter").notNull().default(0),
		/** JSON array of transports, or null. */
		transports: text("transports", { mode: "json" }).$type<string[]>(),
		deviceType: text("device_type")
			.notNull()
			.$type<"singleDevice" | "multiDevice">(),
		backedUp: integer("backed_up", { mode: "boolean" }).notNull(),
		/** The RP ID (base domain) it was made for. */
		rpId: text("rp_id").notNull(),
		name: text("name").notNull(),
		createdAt: integer("created_at").notNull(),
		lastUsedAt: integer("last_used_at"),
		lastUsedNetwork: text("last_used_network").$type<Network>(),
		/** Set when the counter went backwards; cleared only by removing the passkey. */
		counterAlertAt: integer("counter_alert_at"),
	},
	(t) => [uniqueIndex("passkey_credential_id_unique").on(t.credentialId)],
);

/** Single-use recovery codes of the second factor, as SHA-256 hashes. */
export const totpRecoveryCode = sqliteTable("totp_recovery_code", {
	id: text("id").primaryKey(),
	ownerId: text("owner_id")
		.notNull()
		.references(() => owner.id),
	codeHash: text("code_hash").notNull().unique(),
	usedAt: integer("used_at"),
});

/** Why a session ended (`session.ended_by`): `revoked` is the owner ending it on purpose (logout, a revoked device, 2FA). */
export type SessionEnd =
	"idle" | "expired" | "signin-off" | "replaced" | "revoked";

export const session = sqliteTable("session", {
	id: text("id").primaryKey(),
	tokenHash: text("token_hash").notNull().unique(),
	ownerId: text("owner_id")
		.notNull()
		.references(() => owner.id),
	createdAt: integer("created_at").notNull(),
	lastSeenAt: integer("last_seen_at").notNull(),
	expiresAt: integer("expires_at").notNull(),
	ip: text("ip"),
	userAgent: text("user_agent"),
	revokedAt: integer("revoked_at"),
	lastLoginAt: integer("last_login_at"),
	/** The network the session was made on; null on a row from before 0059 (it never validates). */
	network: text("network").$type<Network>(),
	/** `login_device.id`; null on a row from before 0059. */
	deviceId: text("device_id"),
	/** When the owner last confirmed with password and code; a critical call consumes it. */
	criticalAt: integer("critical_at"),
	/** Why `revokedAt` was set: `idle`, `expired`, `signin-off`, `replaced` or `revoked` (on purpose); null while live (0060). */
	endedBy: text("ended_by").$type<SessionEnd>(),
	/** When a passkey last proved this session: the sign-in or a confirm (0097). */
	passkeyAt: integer("passkey_at"),
});

/** A session made over plain http from another machine (`auth/session-transport.ts`): a row here marks it. */
export const sessionTransport = sqliteTable("session_transport", {
	sessionId: text("session_id")
		.primaryKey()
		.references(() => session.id, { onDelete: "cascade" }),
});

export const audit = sqliteTable(
	"audit",
	{
		id: integer("id").primaryKey({ autoIncrement: true }),
		ts: integer("ts").notNull(),
		actor: text("actor"),
		action: text("action").notNull(),
		target: text("target"),
		ip: text("ip"),
		detail: text("detail", { mode: "json" }),
		/** The box the action was about; null: this server. */
		box: text("box"),
	},
	// The last row of one action (`passkeys.list` reads the last `passkey.code-off`) without scanning the table.
	(table) => [
		index("audit_action_ts_idx").on(table.action, table.ts),
		// Settings > Logs, and the removal of old rows
		index("audit_ts_idx").on(table.ts),
	],
);

export const setting = sqliteTable("setting", {
	key: text("key").primaryKey(),
	value: text("value", { mode: "json" }).notNull(),
	updatedAt: integer("updated_at").notNull(),
});

export const job = sqliteTable("job", {
	id: text("id").primaryKey(),
	kind: text("kind").notNull(),
	state: text("state").notNull(),
	progress: integer("progress"),
	message: text("message"),
	createdAt: integer("created_at").notNull(),
	updatedAt: integer("updated_at").notNull(),
	/** What the job works on: a machine or image name. */
	target: text("target"),
	steps: text("steps", { mode: "json" }).$type<
		{ label: string; state: "pending" | "running" | "done" | "failed" }[]
	>(),
	result: text("result", { mode: "json" }).$type<Record<string, unknown>>(),
	params: text("params", { mode: "json" }).$type<unknown>(),
	/** "in-process" or "runner": whether a process outside the server could still be alive after a restart. */
	runner: text("runner"),
	/** The box the job works on; null: this server. */
	box: text("box"),
	/** A unit on that box carries the job out: "pending", or "cancel" once a cancel was asked. Null: this server does. */
	remote: text("remote").$type<"pending" | "cancel">(),
});

/** A chunked ISO upload in progress (2a.10); the staging file is `<uploads dir>/<id>.part`. */
export const isoUpload = sqliteTable("iso_upload", {
	id: text("id").primaryKey(),
	name: text("name").notNull(),
	sizeBytes: integer("size_bytes").notNull(),
	receivedBytes: integer("received_bytes").notNull(),
	createdAt: integer("created_at").notNull(),
	updatedAt: integer("updated_at").notNull(),
	state: text("state")
		.$type<"open" | "finishing" | "done" | "aborted">()
		.notNull()
		.default("open"),
});

/** The box whose image library an upload goes into, when it is not this server (no row: this server). */
export const isoUploadBox = sqliteTable("iso_upload_box", {
	uploadId: text("upload_id")
		.primaryKey()
		.references(() => isoUpload.id, { onDelete: "cascade" }),
	box: text("box").notNull(),
});

/** A line of a machine's Logs tab (2a.14). The newest 2000 per machine are kept. */
export const machineEvent = sqliteTable(
	"machine_event",
	{
		id: integer("id").primaryKey({ autoIncrement: true }),
		uuid: text("uuid").notNull(),
		ts: integer("ts").notNull(),
		level: text("level").$type<"info" | "warn" | "error">().notNull(),
		source: text("source").$type<"neo" | "libvirt" | "agent">().notNull(),
		message: text("message").notNull(),
	},
	(table) => [index("machine_event_uuid_ts_idx").on(table.uuid, table.ts)],
);

/** When a machine last started (2a.14) and when its last stop was seen (2c.4; null while it runs). */
export const machineRuntime = sqliteTable("machine_runtime", {
	uuid: text("uuid").primaryKey(),
	/** 0: a stop was seen without ever seeing the start. */
	startedAt: integer("started_at").notNull(),
	stoppedAt: integer("stopped_at"),
});

export const metricSample = sqliteTable(
	"metric_sample",
	{
		ts: integer("ts").notNull(),
		kind: text("kind").notNull(),
		value: text("value", { mode: "json" }).notNull(),
	},
	(table) => [index("metric_sample_ts_idx").on(table.ts)],
);

/** The points of each machine's history tiers (2c.5), so the charts survive a restart of neo. */
export const vmMetricSample = sqliteTable(
	"vm_metric_sample",
	{
		uuid: text("uuid").notNull(),
		tier: text("tier").notNull(),
		ts: integer("ts").notNull(),
		point: text("point", { mode: "json" }).notNull(),
	},
	(table) => [
		index("vm_metric_sample_uuid_tier_ts_idx").on(
			table.uuid,
			table.tier,
			table.ts,
		),
	],
);

export const sshKey = sqliteTable(
	"ssh_key",
	{
		id: text("id").primaryKey(),
		name: text("name").notNull().unique(),
		publicKey: text("public_key").notNull(),
		privateKeyEnc: text("private_key_enc").notNull(),
		fingerprint: text("fingerprint").notNull(),
		isDefault: integer("is_default", { mode: "boolean" })
			.notNull()
			.default(false),
		createdAt: integer("created_at").notNull(),
		lastUsedAt: integer("last_used_at"),
	},
	// At most one default key.
	(table) => [
		uniqueIndex("ssh_key_default_unique")
			.on(table.isDefault)
			.where(sql`is_default = 1`),
	],
);

/** Host keys trusted on first use (`SshIdentity.dispose` records them); one row per host, port and key type. */
export const knownHost = sqliteTable(
	"known_host",
	{
		host: text("host").notNull(),
		port: integer("port").notNull(),
		keyType: text("key_type").notNull(),
		fingerprint: text("fingerprint").notNull(),
		/** `<key type> <base64 blob>`, the second and third field of a known_hosts line. */
		publicKey: text("public_key").notNull(),
		firstSeenAt: integer("first_seen_at").notNull(),
	},
	(table) => [primaryKey({ columns: [table.host, table.port, table.keyType] })],
);

/** A machine whose VM user got neo's key (2b.6). Keyed by the machine's uuid; its host keys are trusted under `hostKeyAlias`. */
export const vmTerminalTarget = sqliteTable(
	"vm_terminal_target",
	{
		machineUuid: text("machine_uuid").primaryKey(),
		machineName: text("machine_name").notNull(),
		user: text("user").notNull(),
		port: integer("port").notNull().default(22),
		enrolledAt: integer("enrolled_at").notNull(),
		hostKeyAlias: text("host_key_alias").notNull(),
		/** 1 tmux was there when last looked, 0 it was missing, null not known (2c.7). */
		tmuxPresent: integer("tmux_present"),
		tmuxCheckedAt: integer("tmux_checked_at"),
	},
	(table) => [
		uniqueIndex("vm_terminal_target_machine_name_unique").on(table.machineName),
	],
);

export const terminalSession = sqliteTable("terminal_session", {
	id: text("id").primaryKey(),
	name: text("name").notNull(),
	target: text("target").notNull(),
	user: text("user").notNull(),
	cwd: text("cwd").notNull(),
	createdAt: integer("created_at").notNull(),
	lastActivityAt: integer("last_activity_at").notNull(),
	paneCommand: text("pane_command"),
	/** The owner named it; NULL: from before, or a name sent without saying so (0093). */
	named: integer("named", { mode: "boolean" }),
	/** The repository around `cwd`, as the last listing found it. */
	repo: text("repo"),
	/** Which of its target's sessions this is, to tell alike titles apart; NULL: from before, until it is listed (0093). */
	number: integer("number"),
	scrollbackLines: integer("scrollback_lines").notNull(),
	state: text("state", { enum: ["running", "ended"] })
		.notNull()
		.default("running"),
});

export const terminalAttachment = sqliteTable(
	"terminal_attachment",
	{
		sessionId: text("session_id")
			.notNull()
			.references(() => terminalSession.id, { onDelete: "cascade" }),
		deviceId: text("device_id").notNull(),
		deviceLabel: text("device_label").notNull(),
		deviceKind: text("device_kind", { enum: ["desktop", "phone"] }).notNull(),
		role: text("role", { enum: ["controller", "mirror"] }).notNull(),
		attachedAt: integer("attached_at").notNull(),
		lastSeenAt: integer("last_seen_at").notNull(),
	},
	(table) => [primaryKey({ columns: [table.sessionId, table.deviceId] })],
);

/** A compose stack (3.3). `source` is the validated `StackSource`; `compose_draft` is the text of an inline stack. */
export const stack = sqliteTable(
	"stack",
	{
		id: text("id").primaryKey(),
		name: text("name").notNull(),
		sourceKind: text("source_kind")
			.$type<"inline" | "directory" | "git">()
			.notNull(),
		source: text("source", { mode: "json" }).$type<unknown>().notNull(),
		tags: text("tags", { mode: "json" }).$type<string[]>().notNull(),
		description: text("description").notNull().default(""),
		autoDeploy: text("auto_deploy", { mode: "json" })
			.$type<unknown>()
			.notNull(),
		restartPolicy: text("restart_policy").notNull(),
		hooks: text("hooks", { mode: "json" }).$type<unknown>().notNull(),
		limits: text("limits", { mode: "json" }).$type<unknown>().notNull(),
		lanAccess: integer("lan_access", { mode: "boolean" })
			.notNull()
			.default(false),
		composeDraft: text("compose_draft"),
		draftSha256: text("draft_sha256"),
		deployedRev: integer("deployed_rev"),
		approval: text("approval", { mode: "json" }).$type<unknown>(),
		/** `{ service, port }`: the service published under the stack's internal name (3.8). */
		internal: text("internal", { mode: "json" }).$type<unknown>(),
		/** `{ service, containerPort, hostPort }`: the opt-in LAN port (3.8). */
		direct: text("direct", { mode: "json" }).$type<unknown>(),
		createdAt: integer("created_at").notNull(),
		updatedAt: integer("updated_at").notNull(),
		/** The box the stack is on ("local": this server). Set when it is made. */
		box: text("box").notNull().default("local"),
	},
	(table) => [uniqueIndex("stack_name_unique").on(table.name)],
);

/** One deploy of a stack. Holds the names of the secrets, never a value. */
export const stackRevision = sqliteTable(
	"stack_revision",
	{
		stackId: text("stack_id").notNull(),
		rev: integer("rev").notNull(),
		at: integer("at").notNull(),
		trigger: text("trigger").notNull(),
		message: text("message").notNull().default(""),
		commit: text("commit"),
		composeText: text("compose_text").notNull(),
		composeSha256: text("compose_sha256").notNull(),
		envPlain: text("env_plain", { mode: "json" })
			.$type<Record<string, string>>()
			.notNull(),
		secretKeys: text("secret_keys", { mode: "json" })
			.$type<string[]>()
			.notNull(),
		overrideText: text("override_text"),
		images: text("images", { mode: "json" })
			.$type<{ service: string; image: string; digest: string | null }[]>()
			.notNull(),
		risks: text("risks", { mode: "json" }).$type<string[]>().notNull(),
		lanAccess: integer("lan_access", { mode: "boolean" })
			.notNull()
			.default(false),
		result: text("result").notNull(),
		durationMs: integer("duration_ms"),
		note: text("note"),
		jobId: text("job_id"),
		/** The commit of the stack's files in `files.git` at this revision (null: not versioned). */
		filesCommit: text("files_commit"),
		/** The files this revision changed against the one before (`StackFilesChanged`). */
		filesChanged: text("files_changed", {
			mode: "json",
		}).$type<{
			entries: { path: string; change: "A" | "M" | "D"; bytes: number }[];
			total: number;
		}>(),
		/** Why the files were not versioned. */
		filesNote: text("files_note"),
	},
	(table) => [primaryKey({ columns: [table.stackId, table.rev] })],
);

/** The variables of a stack. A secret's value is in `sealed_secret` as `stack/<id>/env/<KEY>`. */
export const stackEnv = sqliteTable(
	"stack_env",
	{
		stackId: text("stack_id").notNull(),
		key: text("key").notNull(),
		kind: text("kind").$type<"plain" | "secret">().notNull(),
		valuePlain: text("value_plain"),
		updatedAt: integer("updated_at").notNull(),
	},
	(table) => [primaryKey({ columns: [table.stackId, table.key] })],
);

/** AES-256-GCM blobs; the name is the AAD (`SecretStore`). */
export const sealedSecret = sqliteTable("sealed_secret", {
	name: text("name").primaryKey(),
	blob: text("blob").notNull(),
	updatedAt: integer("updated_at").notNull(),
});

/** The fixed address of a published service on `neo-proxy` (3.7). */
export const stackIp = sqliteTable(
	"stack_ip",
	{
		stackId: text("stack_id").notNull(),
		service: text("service").notNull(),
		ip: text("ip").notNull(),
	},
	(table) => [
		primaryKey({ columns: [table.stackId, table.service] }),
		uniqueIndex("stack_ip_ip_unique").on(table.ip),
	],
);

/**
 * One internal name of a stack (3.8): a stack has any number of them. `id` (12 hex) is also the slot of the name's
 * gateway route. The row keeps the whole choice (label, service, port, access, auth, last route check), also while the
 * name is switched off; the published services of a stack are those of its enabled rows. Rows are listed in creation
 * order (rowid). The label is unique across all rows. The column `stack.internal` is no longer read or written.
 */
export const stackExposure = sqliteTable(
	"stack_exposure",
	{
		id: text("id").primaryKey(),
		stackId: text("stack_id").notNull(),
		label: text("label").notNull(),
		service: text("service").notNull(),
		port: integer("port").notNull(),
		enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
		access: text("access", { mode: "json" }).notNull().$type<unknown>(),
		/** RouteAuth; kept while the name is off. */
		auth: text("auth", { enum: ["none", "neo", "login"] })
			.notNull()
			.default("none"),
		check: text("check", { mode: "json" }).$type<unknown>(),
		updatedAt: integer("updated_at").notNull(),
	},
	(table) => [
		index("stack_exposure_stack_idx").on(table.stackId),
		uniqueIndex("stack_exposure_label_unique").on(table.label),
	],
);

/** The owner wants the stack running while it depends on NAS storage (3.18); lets neo start it when the share is back. */
export const stackNasWanted = sqliteTable("stack_nas_wanted", {
	stackId: text("stack_id").primaryKey(),
	since: integer("since").notNull(),
});

/** A change that only a new deploy puts in place (3.8); cleared when a deploy of the stack succeeds. */
export const stackPendingChange = sqliteTable("stack_pending_change", {
	stackId: text("stack_id").primaryKey(),
	reason: text("reason").notNull(),
	at: integer("at").notNull(),
});

/**
 * A name under the owner's zone that the Cloudflare Tunnel serves (3.11 fills it; `stackId` null: panel, hooks or a machine).
 * `machineId` (kind `machine`) is the UUID of the machine; the name has its own target on the machine (port, scheme and the address pinned when it was saved), not a web address.
 */
export const publicHostname = sqliteTable(
	"public_hostname",
	{
		id: text("id").primaryKey(),
		stackId: text("stack_id"),
		machineId: text("machine_id"),
		kind: text("kind").notNull(),
		hostname: text("hostname").notNull(),
		zone: text("zone").notNull(),
		/** The service of a stack's name (kind `stack`); empty for a machine's. */
		service: text("service"),
		/** The port of the target: a stack's service port, or the port on the machine (kind `machine`). */
		port: integer("port"),
		/**
		 * The target of a machine's name (kind `machine`), pinned when the name was saved: the machine's address then, the
		 * scheme and the certificate check. Null for the other kinds, and for a machine name without a target (it is not served).
		 */
		machineHost: text("machine_host"),
		machineScheme: text("machine_scheme", { enum: ["http", "https"] }),
		machineTlsInsecure: integer("machine_tls_insecure", { mode: "boolean" }),
		access: text("access", { mode: "json" }).notNull().$type<unknown>(),
		enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
		dnsRecordId: text("dns_record_id"),
		accessAppId: text("access_app_id"),
		dnsState: text("dns_state").notNull().default("pending"),
		lastCheck: text("last_check", { mode: "json" }).$type<unknown>(),
		createdAt: integer("created_at").notNull(),
	},
	(table) => [
		uniqueIndex("public_hostname_hostname_unique").on(table.hostname),
	],
);

/** The /24 of a network of a stack that may reach the LAN (3.7). */
export const stackSubnet = sqliteTable(
	"stack_subnet",
	{
		stackId: text("stack_id").notNull(),
		network: text("network").notNull(),
		subnet: text("subnet").notNull(),
	},
	(table) => [
		primaryKey({ columns: [table.stackId, table.network] }),
		uniqueIndex("stack_subnet_subnet_unique").on(table.subnet),
	],
);

/** Git source of a stack (3.4): the webhook id, the polling state and the public deploy key. */
export const stackGit = sqliteTable(
	"stack_git",
	{
		stackId: text("stack_id").primaryKey(),
		hookId: text("hook_id").notNull(),
		/** The commit a poll or a webhook last asked a deploy for. */
		lastHead: text("last_head"),
		lastCheckAt: integer("last_check_at"),
		lastError: text("last_error"),
		failCount: integer("fail_count").notNull().default(0),
		lastDeliveryAt: integer("last_delivery_at"),
		deployKeyPublic: text("deploy_key_public"),
		deployKeyFp: text("deploy_key_fp"),
	},
	(table) => [uniqueIndex("stack_git_hook_id_unique").on(table.hookId)],
);

/** Delivery ids a webhook has seen (a repeat is not deployed twice); pruned after 7 days. */
export const webhookDelivery = sqliteTable(
	"webhook_delivery",
	{
		hookId: text("hook_id").notNull(),
		deliveryId: text("delivery_id").notNull(),
		at: integer("at").notNull(),
	},
	(table) => [primaryKey({ columns: [table.hookId, table.deliveryId] })],
);

/** A login for a private registry (3.9). The password is sealed as `registry/<id>/password`. */
export const registry = sqliteTable(
	"registry",
	{
		id: text("id").primaryKey(),
		host: text("host").notNull(),
		username: text("username").notNull(),
		note: text("note").notNull().default(""),
		allowLan: integer("allow_lan", { mode: "boolean" })
			.notNull()
			.default(false),
		lastCheck: text("last_check", { mode: "json" }).$type<{
			at: number;
			ok: boolean;
			error: string | null;
		}>(),
		createdAt: integer("created_at").notNull(),
	},
	(table) => [uniqueIndex("registry_host_unique").on(table.host)],
);

/** What the last update check found for an image reference (3.9). */
export const imageUpdate = sqliteTable("image_update", {
	ref: text("ref").primaryKey(),
	checkedAt: integer("checked_at").notNull(),
	localDigest: text("local_digest"),
	remoteDigest: text("remote_digest"),
	available: integer("available", { mode: "boolean" }).notNull().default(false),
	error: text("error"),
});

/** A mount the owner added to a stack in the panel (3.18). */
export const stackMount = sqliteTable(
	"stack_mount",
	{
		stackId: text("stack_id").notNull(),
		service: text("service").notNull(),
		target: text("target").notNull(),
		kind: text("kind").notNull(),
		source: text("source").notNull(),
		readOnly: integer("read_only", { mode: "boolean" })
			.notNull()
			.default(false),
	},
	(table) => [
		primaryKey({ columns: [table.stackId, table.service, table.target] }),
	],
);

/**
 * A name under the gateway's zone and where it goes (1b.2b). One route per owner and slot (an owner can have several); the label is unique across owners.
 * `upstream` is a `RouteUpstream`, `access` a `RouteAccess` (@neo/shared).
 */
export const gatewayRoute = sqliteTable(
	"gateway_route",
	{
		id: text("id").primaryKey(),
		label: text("label").notNull(),
		ownerKind: text("owner_kind", {
			enum: ["panel", "machine", "stack", "app", "vscode"],
		}).notNull(),
		ownerRef: text("owner_ref").notNull(),
		/** Names one of the owner's routes (RouteSlot); `''` is the owner's only route, and always so for panel, app and vscode. */
		ownerSlot: text("owner_slot").notNull().default(""),
		listener: text("listener", { enum: ["internal"] })
			.notNull()
			.default("internal"),
		upstream: text("upstream", { mode: "json" }).notNull(),
		access: text("access", { mode: "json" }).notNull(),
		/** RouteAuth: who may open the name. */
		auth: text("auth", { enum: ["none", "neo", "login"] })
			.notNull()
			.default("none"),
		createdAt: integer("created_at").notNull(),
		updatedAt: integer("updated_at").notNull(),
	},
	(table) => [
		uniqueIndex("gateway_route_label_unique").on(table.label),
		uniqueIndex("gateway_route_owner_unique").on(
			table.ownerKind,
			table.ownerRef,
			table.ownerSlot,
		),
	],
);
/**
 * An address the owner marked by command as leading to another neod (`gateway/other-neod.ts`), by the route's owner and
 * slot. `host` is the name that neod answers to.
 */
export const gatewayNeod = sqliteTable(
	"gateway_neod",
	{
		ownerKind: text("owner_kind", {
			enum: ["panel", "machine", "stack", "app", "vscode"],
		}).notNull(),
		ownerRef: text("owner_ref").notNull(),
		ownerSlot: text("owner_slot").notNull().default(""),
		host: text("host").notNull(),
		createdAt: integer("created_at").notNull(),
	},
	(table) => [
		primaryKey({
			columns: [table.ownerKind, table.ownerRef, table.ownerSlot],
		}),
	],
);
/**
 * A custom app of the Desktop view (M9, spec 9.5): a title, an http(s) address and an icon (`IconRef`). `routeId` is set when
 * neo routes the address (gateway_route with owner kind `app` and owner_ref = this id).
 */
export const desktopApp = sqliteTable("desktop_app", {
	id: text("id").primaryKey(),
	title: text("title").notNull(),
	url: text("url").notNull(),
	icon: text("icon", { mode: "json" }).notNull().$type<unknown>(),
	routeId: text("route_id"),
	createdAt: integer("created_at").notNull(),
	updatedAt: integer("updated_at").notNull(),
});

/** An NFS share neo wants mounted (4.2b). `spec` is an NfsMountSpec, `purposes` the MountPurpose list. */
export const nasMount = sqliteTable("nas_mount", {
	name: text("name").primaryKey(),
	spec: text("spec", { mode: "json" }).notNull(),
	purposes: text("purposes", { mode: "json" }).notNull(),
	createdAt: integer("created_at").notNull(),
	updatedAt: integer("updated_at").notNull(),
});

/** The backup schedule of one machine (4.3b). `schedule` is a BackupSchedule without its target, `target` a BackupTarget. */
export const backupSchedule = sqliteTable("backup_schedule", {
	machineUuid: text("machine_uuid").primaryKey(),
	enabled: integer("enabled", { mode: "boolean" }).notNull(),
	schedule: text("schedule", { mode: "json" }).notNull(),
	retention: text("retention", { mode: "json" }).notNull(),
	target: text("target", { mode: "json" }).notNull(),
	updatedAt: integer("updated_at").notNull(),
});

/** One VM backup attempt (4.3a). `path` is relative to the share. */
export const vmBackup = sqliteTable(
	"vm_backup",
	{
		id: text("id").primaryKey(),
		machineUuid: text("machine_uuid").notNull(),
		machineName: text("machine_name").notNull(),
		mount: text("mount").notNull(),
		path: text("path").notNull(),
		kind: text("kind", { enum: ["manual", "scheduled"] }).notNull(),
		state: text("state", {
			enum: ["running", "succeeded", "failed"],
		}).notNull(),
		startedAt: integer("started_at").notNull(),
		finishedAt: integer("finished_at"),
		bytes: integer("bytes"),
		jobId: text("job_id"),
		verifiedAt: integer("verified_at"),
		message: text("message"),
		consistent: text("consistent"),
		firmwareEncrypted: integer("firmware_encrypted", { mode: "boolean" })
			.notNull()
			.default(false),
		/** `folder`: a plaintext folder on the share (all backups before 0055). `restic`: a snapshot of the Docker backups' repository. */
		format: text("format", { enum: ["folder", "restic"] })
			.notNull()
			.default("folder"),
		snapshotId: text("snapshot_id"),
		/** `restic` rows: the repository folder the snapshot is in (the Docker backups' target may move). Null: a folder backup or an older row. */
		repoDir: text("repo_dir"),
		/** The machine's space used in the repository right after this backup (and its retention); null: not known. */
		keptBytes: integer("kept_bytes"),
		/** A streamed backup: the snapshots that hold its disks, one each (`snapshotId` is the head). Null: every other row. */
		diskSnapshots: text("disk_snapshots", { mode: "json" }).$type<string[]>(),
	},
	(table) => [
		index("vm_backup_machine_idx").on(table.machineUuid, table.startedAt),
	],
);

/** What one stack backs up (4.4): a StackBackupConfig as JSON. No row: the defaults. */
export const backupStack = sqliteTable("backup_stack", {
	stackId: text("stack_id").primaryKey(),
	config: text("config", { mode: "json" }).notNull().$type<unknown>(),
	updatedAt: integer("updated_at").notNull(),
});

/** One Docker backup, restore or maintenance attempt (4.4). `stackId` is null for maintenance and verification. */
export const dockerBackupRun = sqliteTable(
	"docker_backup_run",
	{
		id: text("id").primaryKey(),
		jobId: text("job_id").notNull(),
		stackId: text("stack_id"),
		kind: text("kind", { enum: ["backup", "restore", "maintain"] }).notNull(),
		at: integer("at").notNull(),
		durationMs: integer("duration_ms"),
		result: text("result", {
			enum: ["running", "succeeded", "failed", "interrupted"],
		}).notNull(),
		snapshotId: text("snapshot_id"),
		bytesAdded: integer("bytes_added"),
		error: text("error"),
		/** Who started it; null for rows from before the items layer (shown as manual). */
		trigger: text("trigger", {
			enum: ["scheduled", "manual", "pre-update"],
		}),
		/** The stack's space used in the repository right after this backup (and its retention); null: not known. */
		keptBytes: integer("kept_bytes"),
	},
	(table) => [index("docker_backup_run_at_idx").on(table.at)],
);

/**
 * The owner's note on one backup and how long it stays. `runId` is the id of the run that made it (`vm_backup`,
 * `docker_backup_run` or `backup_run`). No row: no note, and the default of its trigger.
 */
export const backupNote = sqliteTable(
	"backup_note",
	{
		runId: text("run_id").primaryKey(),
		itemId: text("item_id").notNull(),
		note: text("note"),
		keep: text("keep").notNull(),
		updatedAt: integer("updated_at").notNull(),
	},
	(table) => [index("backup_note_item_idx").on(table.itemId)],
);

// ---- backup items (refine round, B1) ----

/**
 * An item of a kind that has no table of its own (neo, folders of this host, other servers), or the overlay of a stack (`ref` is
 * the stack id; only `enabled` and `schedule` count there). `schedule` null: the group's defaults apply.
 */
export const backupItem = sqliteTable(
	"backup_item",
	{
		id: text("id").primaryKey(),
		kind: text("kind").notNull(),
		ref: text("ref"),
		name: text("name").notNull(),
		enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
		schedule: text("schedule", { mode: "json" }).$type<unknown>(),
		config: text("config", { mode: "json" }).notNull().$type<unknown>(),
		createdAt: integer("created_at").notNull(),
		updatedAt: integer("updated_at").notNull(),
	},
	(table) => [index("backup_item_kind_idx").on(table.kind)],
);

/**
 * A server backed up over SSH (B6). Its items are `backup_item` rows with `ref` = this id. The private key is a sealed secret; the
 * host key is the one the owner trusted (`type base64`, as a known_hosts line holds it).
 */
export const backupServer = sqliteTable(
	"backup_server",
	{
		id: text("id").primaryKey(),
		name: text("name").notNull(),
		address: text("address").notNull(),
		port: integer("port").notNull().default(22),
		user: text("user").notNull(),
		hostKeyType: text("host_key_type"),
		hostKeyFingerprint: text("host_key_fingerprint"),
		hostKey: text("host_key"),
		system: text("system"),
		rights: text("rights", { mode: "json" }).$type<unknown>(),
		lastTest: text("last_test", { mode: "json" }).$type<unknown>(),
		/** The newest scan for things that are not backed up (at, error, found). */
		lastScan: text("last_scan", { mode: "json" }).$type<unknown>(),
		/** What the owner chose not to back up (kind and name). */
		scanIgnored: text("scan_ignored", { mode: "json" }).$type<unknown>(),
		createdAt: integer("created_at").notNull(),
		updatedAt: integer("updated_at").notNull(),
	},
	(table) => [
		uniqueIndex("backup_server_name_idx").on(sql`${table.name} COLLATE NOCASE`),
	],
);

/** One run (backup, restore, check or prune) of an item of those kinds. Columns follow `BackupRunView`. */
export const backupRun = sqliteTable(
	"backup_run",
	{
		id: text("id").primaryKey(),
		itemId: text("item_id").notNull(),
		kind: text("kind", {
			enum: ["backup", "restore", "check", "prune"],
		}).notNull(),
		trigger: text("trigger", {
			enum: ["scheduled", "manual", "pre-update"],
		}).notNull(),
		startedAt: integer("started_at").notNull(),
		finishedAt: integer("finished_at"),
		result: text("result", {
			enum: ["running", "succeeded", "failed", "skipped", "interrupted"],
		}).notNull(),
		bytes: integer("bytes"),
		addedBytes: integer("added_bytes"),
		snapshotId: text("snapshot_id"),
		consistency: text("consistency"),
		verifiedAt: integer("verified_at"),
		error: text("error"),
		pruned: integer("pruned", { mode: "boolean" }).notNull().default(false),
		jobId: text("job_id"),
		/** The item's space used in the repository right after this run (and its retention); null: not known. */
		keptBytes: integer("kept_bytes"),
		/** Files the run did not copy because they could not be read (its note says which); 0 for a run that copied everything. */
		warnings: integer("warnings").notNull().default(0),
	},
	(table) => [
		index("backup_run_item_started_idx").on(table.itemId, table.startedAt),
	],
);

/** The space an item's kept snapshots use in the repository (`restic stats --mode raw-data`), and when it was measured. */
export const backupItemSpace = sqliteTable("backup_item_space", {
	itemId: text("item_id").primaryKey(),
	bytes: integer("bytes").notNull(),
	at: integer("at").notNull(),
});

/**
 * A folder or a page of the Notes app. `parentId` is a folder (null: top level), `sort` the position among the siblings.
 * `plainText` is the lowercased text of the page, refreshed with its snapshot, for the search. Deleting a row takes its
 * descendants, tags, updates and snapshot with it (cascade); the store only deletes trashed notes.
 */
export const note = sqliteTable(
	"note",
	{
		id: text("id").primaryKey(),
		parentId: text("parent_id").references((): AnySQLiteColumn => note.id, {
			onDelete: "cascade",
		}),
		kind: text("kind", { enum: ["folder", "page"] }).notNull(),
		title: text("title").notNull(),
		sort: integer("sort").notNull(),
		plainText: text("plain_text").notNull().default(""),
		createdAt: integer("created_at").notNull(),
		updatedAt: integer("updated_at").notNull(),
		trashedAt: integer("trashed_at"),
	},
	(table) => [index("note_parent_idx").on(table.parentId)],
);

/** How a page is shown (0099). No row: normal width. */
export const noteView = sqliteTable("note_view", {
	noteId: text("note_id")
		.primaryKey()
		.references(() => note.id, { onDelete: "cascade" }),
	fullWidth: integer("full_width", { mode: "boolean" }).notNull(),
});

export const noteTag = sqliteTable(
	"note_tag",
	{
		noteId: text("note_id")
			.notNull()
			.references(() => note.id, { onDelete: "cascade" }),
		tag: text("tag").notNull(),
	},
	(table) => [
		primaryKey({ columns: [table.noteId, table.tag] }),
		index("note_tag_tag_idx").on(table.tag),
	],
);

/** The Yjs updates of a page since its snapshot; `seq` only grows per page (it continues after the snapshot's `upToSeq`). */
export const noteUpdate = sqliteTable(
	"note_update",
	{
		noteId: text("note_id")
			.notNull()
			.references(() => note.id, { onDelete: "cascade" }),
		seq: integer("seq").notNull(),
		bytes: blob("bytes", { mode: "buffer" }).notNull(),
	},
	(table) => [primaryKey({ columns: [table.noteId, table.seq] })],
);

/** The whole Yjs state of a page as of update `upToSeq`. */
export const noteSnapshot = sqliteTable("note_snapshot", {
	noteId: text("note_id")
		.primaryKey()
		.references(() => note.id, { onDelete: "cascade" }),
	bytes: blob("bytes", { mode: "buffer" }).notNull(),
	upToSeq: integer("up_to_seq").notNull(),
});

/**
 * An attachment of a note (Notes N2). `name` is the cleaned display name (never a path); the bytes live in
 * `<notes root>/files/<stored_name>` where `stored_name` is chosen by the server. `note_id` has no foreign key: the
 * attachment routes only need it as a label, and the note tables are owned by the store.
 */
export const noteFile = sqliteTable(
	"note_file",
	{
		id: text("id").primaryKey(),
		noteId: text("note_id").notNull(),
		name: text("name").notNull(),
		mime: text("mime").notNull(),
		size: integer("size").notNull(),
		sha256: text("sha256").notNull(),
		storedName: text("stored_name").notNull(),
		createdAt: integer("created_at").notNull(),
	},
	(table) => [index("note_file_note_idx").on(table.noteId)],
);

/**
 * Notes: ids removed by "delete forever" (written in the same transaction as the delete, kept 30 days). The JSON backup of a
 * note is deleted from the share only for an id in here; a copy the database knows nothing about is moved aside instead.
 */
export const noteDeleted = sqliteTable("note_deleted", {
	id: text("id").primaryKey(),
	deletedAt: integer("deleted_at").notNull(),
});

/**
 * A kept version of a page (0141): `content` is the gzip of the canonical JSON of its blocks, `at` when that content was
 * last changed, `device` who changed it, `keptAt` when the copy was taken. Thinning goes by `keptAt`, so that the state
 * before today's edit of a page nobody touched for a year is not old at once. `name` is the owner's: never thinned.
 */
export const noteVersion = sqliteTable(
	"note_version",
	{
		id: text("id").primaryKey(),
		noteId: text("note_id")
			.notNull()
			.references(() => note.id, { onDelete: "cascade" }),
		at: integer("at").notNull(),
		keptAt: integer("kept_at").notNull(),
		device: text("device").notNull().default(""),
		reason: text("reason", {
			enum: ["edit", "deletion", "restore", "ai"],
		}).notNull(),
		name: text("name"),
		unnamedAt: integer("unnamed_at"),
		content: blob("content", { mode: "buffer" }).notNull(),
		sha256: text("sha256").notNull(),
		size: integer("size").notNull(),
		fileIds: text("file_ids", { mode: "json" }).$type<string[]>().notNull(),
	},
	(table) => [index("note_version_note_idx").on(table.noteId, table.at)],
);

/** A version that was thinned (0141): only for these does the copy in the Notes storage go. */
export const noteVersionRemoved = sqliteTable("note_version_removed", {
	id: text("id").primaryKey(),
	removedAt: integer("removed_at").notNull(),
});

/** The device that changed a page last (0141), written only when it changes. */
export const noteLastEdit = sqliteTable("note_last_edit", {
	noteId: text("note_id")
		.primaryKey()
		.references(() => note.id, { onDelete: "cascade" }),
	device: text("device").notNull(),
	at: integer("at").notNull(),
});

/**
 * Notes databases (0142). A database is a `note` row of kind page plus one here; `note_id` is its id. Deleting that note for
 * good takes all of the following along.
 */
export const noteDatabase = sqliteTable("note_database", {
	noteId: text("note_id")
		.primaryKey()
		.references(() => note.id, { onDelete: "cascade" }),
	/** Columns, views and roles (`DbSchema`), as it was written: unknown parts of a later neod stay. */
	schema: text("schema", { mode: "json" }).$type<unknown>().notNull(),
	rev: integer("rev").notNull().default(0),
	schemaAt: integer("schema_at").notNull(),
	schemaDevice: text("schema_device").notNull().default(""),
	updatedAt: integer("updated_at").notNull(),
	/** What the housekeeping has seen of values without a column (`notes/db-orphans.ts`). */
	orphans: text("orphans", { mode: "json" }).$type<unknown>(),
});

export const noteEntry = sqliteTable(
	"note_entry",
	{
		databaseId: text("database_id")
			.notNull()
			.references(() => noteDatabase.noteId, { onDelete: "cascade" }),
		id: text("id").notNull(),
		pageId: text("page_id").references(() => note.id, { onDelete: "set null" }),
		title: text("title").notNull(),
		data: text("data", { mode: "json" }).$type<unknown>().notNull(),
		sort: text("sort").notNull(),
		createdAt: integer("created_at").notNull(),
		updatedAt: integer("updated_at").notNull(),
		deletedAt: integer("deleted_at"),
		bytes: integer("bytes").notNull(),
	},
	(table) => [
		primaryKey({ columns: [table.databaseId, table.id] }),
		index("note_entry_order_idx").on(
			table.databaseId,
			table.deletedAt,
			table.sort,
		),
		uniqueIndex("note_entry_page_idx").on(table.pageId),
	],
);

export const noteEntryChange = sqliteTable(
	"note_entry_change",
	{
		seq: integer("seq").primaryKey({ autoIncrement: true }),
		databaseId: text("database_id")
			.notNull()
			.references(() => noteDatabase.noteId, { onDelete: "cascade" }),
		entryId: text("entry_id").notNull(),
		at: integer("at").notNull(),
		device: text("device").notNull().default(""),
		what: text("what", { mode: "json" }).$type<unknown>().notNull(),
	},
	(table) => [
		index("note_entry_change_idx").on(
			table.databaseId,
			table.entryId,
			table.seq,
		),
	],
);

export const noteDatabaseVersion = sqliteTable(
	"note_database_version",
	{
		id: text("id").primaryKey(),
		databaseId: text("database_id")
			.notNull()
			.references(() => noteDatabase.noteId, { onDelete: "cascade" }),
		at: integer("at").notNull(),
		keptAt: integer("kept_at").notNull(),
		device: text("device").notNull().default(""),
		reason: text("reason", {
			enum: ["edit", "deletion", "restore"],
		}).notNull(),
		name: text("name"),
		unnamedAt: integer("unnamed_at"),
		content: blob("content", { mode: "buffer" }).notNull(),
		sha256: text("sha256").notNull(),
		size: integer("size").notNull(),
	},
	(table) => [
		index("note_database_version_idx").on(table.databaseId, table.at),
	],
);

export const noteDatabaseRequest = sqliteTable(
	"note_database_request",
	{
		databaseId: text("database_id")
			.notNull()
			.references(() => noteDatabase.noteId, { onDelete: "cascade" }),
		commandId: text("command_id").notNull(),
		at: integer("at").notNull(),
		/** Empty: the answer was dropped, the request is still done. */
		result: blob("result", { mode: "buffer" }).notNull(),
		holdsValues: integer("holds_values", { mode: "boolean" })
			.notNull()
			.default(true),
	},
	(table) => [primaryKey({ columns: [table.databaseId, table.commandId] })],
);

/** Settings > Updates: one run of an apt unit that neo started (0028). `result` is the parsed list of a check. */
export const aptRun = sqliteTable(
	"apt_run",
	{
		id: text("id").primaryKey(),
		kind: text("kind").notNull(),
		invocation: text("invocation"),
		state: text("state").notNull(),
		startedAt: integer("started_at").notNull(),
		endedAt: integer("ended_at"),
		exitStatus: integer("exit_status"),
		actor: text("actor"),
		summary: text("summary").notNull().default(""),
		result: text("result", { mode: "json" }),
		log: text("log").notNull().default(""),
	},
	(table) => [index("apt_run_started_idx").on(table.startedAt)],
);

/** A stack's own image update policy (0029); a stack without a row follows the default in `setting.imageUpdatePolicy`. */
export const stackImagePolicy = sqliteTable("stack_image_policy", {
	stackId: text("stack_id").primaryKey(),
	mode: text("mode").notNull(),
	updatedAt: integer("updated_at").notNull(),
});

/** What the image update policy did for a stack, or why it did not (0029). */
export const imagePolicyRun = sqliteTable(
	"image_policy_run",
	{
		id: text("id").primaryKey(),
		at: integer("at").notNull(),
		stack: text("stack").notNull(),
		ref: text("ref").notNull(),
		remoteDigest: text("remote_digest"),
		result: text("result").notNull(),
		detail: text("detail").notNull().default(""),
	},
	(table) => [
		index("image_policy_run_at_idx").on(table.at),
		index("image_policy_run_seen_idx").on(
			table.stack,
			table.ref,
			table.remoteDigest,
		),
	],
);
/**
 * The history of neo's own updates and rollbacks (wave 2, lane UN). `state` moves preparing -> running -> succeeded | failed;
 * `run_id` is the id the root helper gave the installer unit, which `status.json` carries. `db_copy` is the name of the copy of
 * the database made before the run (`pre-update-<version>.db`).
 */
export const neoUpdate = sqliteTable(
	"neo_update",
	{
		id: text("id").primaryKey(),
		kind: text("kind").$type<"update" | "rollback">().notNull(),
		fromVersion: text("from_version").notNull(),
		toVersion: text("to_version").notNull(),
		state: text("state")
			.$type<"preparing" | "running" | "succeeded" | "failed" | "rolled-back">()
			.notNull(),
		runId: text("run_id"),
		dbCopy: text("db_copy"),
		fromMigrations: integer("from_migrations").notNull(),
		toMigrations: integer("to_migrations").notNull(),
		message: text("message"),
		actor: text("actor").notNull(),
		startedAt: integer("started_at").notNull(),
		finishedAt: integer("finished_at"),
		// Signed updates (migration 0080); null on rows from before.
		source: text("source").$type<"upload" | "feed">(),
		channel: text("channel").$type<"release" | "beta" | "nightly" | "local">(),
		signedBy: text("signed_by"),
		reason: text("reason"),
	},
	(table) => [index("neo_update_started_idx").on(table.startedAt)],
);

/** The one upload of a release tarball in progress or waiting for the owner's go (`summary` is the JSON of its preview). */
export const neoUpdateUpload = sqliteTable("neo_update_upload", {
	id: text("id").primaryKey(),
	fileName: text("file_name").notNull(),
	sizeBytes: integer("size_bytes").notNull(),
	receivedBytes: integer("received_bytes").notNull(),
	state: text("state").$type<"open" | "ready" | "aborted">().notNull(),
	sha256: text("sha256"),
	summary: text("summary"),
	createdAt: integer("created_at").notNull(),
	updatedAt: integer("updated_at").notNull(),
	// Signed updates (migration 0080): a manual upload or a build the feed found, and its signed manifest and signature.
	source: text("source").$type<"upload" | "feed">().default("upload").notNull(),
	manifest: text("manifest"),
	signature: text("signature"),
});
/**
 * Activity: the saved history of what uses the host (migration 0031). One row per series (kind and key), tier and step; `cpuPct`
 * is a percent of the whole host, `usedBytes`/`totalBytes` carry disks and memory limits. Tiers: m1 (24 h), m5 (7 d), m30 (30 d).
 */
export const activitySample = sqliteTable(
	"activity_sample",
	{
		ts: integer("ts").notNull(),
		tier: text("tier").$type<"m1" | "m5" | "m30">().notNull(),
		kind: text("kind").notNull(),
		key: text("key").notNull(),
		cpuPct: real("cpu_pct").notNull().default(0),
		memBytes: integer("mem_bytes").notNull().default(0),
		ioReadBps: real("io_read_bps").notNull().default(0),
		ioWriteBps: real("io_write_bps").notNull().default(0),
		netRxBps: real("net_rx_bps").notNull().default(0),
		netTxBps: real("net_tx_bps").notNull().default(0),
		usedBytes: integer("used_bytes"),
		totalBytes: integer("total_bytes"),
	},
	(table) => [
		index("activity_sample_series_idx").on(
			table.kind,
			table.key,
			table.tier,
			table.ts,
		),
		index("activity_sample_tier_ts_idx").on(table.tier, table.ts),
	],
);

/**
 * Activity: the saved history of the hardware metrics (migration 0037). One row per series (a dotted name from a fixed
 * template, see the hardware metrics spec), tier and step; `value` is the mean since the tier's last row. Same tiers as
 * `activitySample`. The unique index also answers a range read of one series.
 */
export const activityMetric = sqliteTable(
	"activity_metric",
	{
		series: text("series").notNull(),
		tier: text("tier").$type<"m1" | "m5" | "m30">().notNull(),
		at: integer("at").notNull(),
		value: real("value").notNull(),
	},
	(table) => [
		uniqueIndex("activity_metric_series_tier_at_unique").on(
			table.series,
			table.tier,
			table.at,
		),
		index("activity_metric_tier_at_idx").on(table.tier, table.at),
	],
);

/** Activity of a second box (migration 0160): `activitySample` with the box in every row. */
export const activityBoxSample = sqliteTable(
	"activity_box_sample",
	{
		box: text("box").notNull(),
		ts: integer("ts").notNull(),
		tier: text("tier").$type<"m1" | "m5" | "m30">().notNull(),
		kind: text("kind").notNull(),
		key: text("key").notNull(),
		cpuPct: real("cpu_pct").notNull().default(0),
		memBytes: integer("mem_bytes").notNull().default(0),
		ioReadBps: real("io_read_bps").notNull().default(0),
		ioWriteBps: real("io_write_bps").notNull().default(0),
		netRxBps: real("net_rx_bps").notNull().default(0),
		netTxBps: real("net_tx_bps").notNull().default(0),
		usedBytes: integer("used_bytes"),
		totalBytes: integer("total_bytes"),
	},
	(table) => [
		index("activity_box_sample_series_idx").on(
			table.box,
			table.kind,
			table.key,
			table.tier,
			table.ts,
		),
		index("activity_box_sample_tier_ts_idx").on(table.tier, table.ts),
		index("activity_box_sample_box_tier_ts_idx").on(
			table.box,
			table.tier,
			table.ts,
		),
	],
);

/** `activityMetric` of a second box (migration 0160). */
export const activityBoxMetric = sqliteTable(
	"activity_box_metric",
	{
		box: text("box").notNull(),
		series: text("series").notNull(),
		tier: text("tier").$type<"m1" | "m5" | "m30">().notNull(),
		at: integer("at").notNull(),
		value: real("value").notNull(),
	},
	(table) => [
		uniqueIndex("activity_box_metric_series_tier_at_unique").on(
			table.box,
			table.series,
			table.tier,
			table.at,
		),
		index("activity_box_metric_tier_at_idx").on(table.tier, table.at),
		index("activity_box_metric_box_tier_at_idx").on(
			table.box,
			table.tier,
			table.at,
		),
	],
);

/** Activity: the events timeline (migration 0032). `dedupeKey` is unique when set, so a polling source can write an event every round. */
export const activityEvent = sqliteTable(
	"activity_event",
	{
		id: integer("id").primaryKey({ autoIncrement: true }),
		ts: integer("ts").notNull(),
		kind: text("kind").notNull(),
		severity: text("severity")
			.$type<"info" | "warn" | "error">()
			.notNull()
			.default("info"),
		title: text("title").notNull(),
		detail: text("detail"),
		subjectKind: text("subject_kind"),
		subjectKey: text("subject_key"),
		source: text("source").notNull(),
		dedupeKey: text("dedupe_key"),
	},
	(table) => [
		uniqueIndex("activity_event_dedupe_unique").on(table.dedupeKey),
		index("activity_event_ts_idx").on(table.ts),
		index("activity_event_subject_idx").on(
			table.subjectKind,
			table.subjectKey,
			table.ts,
		),
	],
);

/** Connectivity monitor (0034): the owner's list of targets; the defaults are written by the service on its first start. */
export const connectivityTarget = sqliteTable(
	"connectivity_target",
	{
		id: text("id").primaryKey(),
		position: integer("position").notNull(),
		name: text("name").notNull(),
		kind: text("kind", {
			enum: ["icmp", "tcp", "https", "dns", "builtin"],
		}).notNull(),
		group: text("target_group", {
			enum: ["internet", "network", "service"],
		}).notNull(),
		host: text("host"),
		port: integer("port"),
		url: text("url"),
		expectStatus: integer("expect_status"),
		query: text("query"),
		builtin: text("builtin", {
			enum: ["gateway", "tunnel", "tailscale", "nas"],
		}),
		intervalSec: integer("interval_sec").notNull().default(30),
		timeoutMs: integer("timeout_ms").notNull().default(3000),
		threshold: integer("threshold").notNull().default(3),
		enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
		isDefault: integer("is_default", { mode: "boolean" })
			.notNull()
			.default(false),
		createdAt: integer("created_at").notNull(),
		updatedAt: integer("updated_at").notNull(),
	},
	(table) => [uniqueIndex("connectivity_target_name_unique").on(table.name)],
);

/** Connectivity monitor (0035): probe results per target in 5 minute buckets; `hist` is a JSON array of latency bin counts. */
export const connectivityResult = sqliteTable(
	"connectivity_result",
	{
		targetId: text("target_id").notNull(),
		bucketTs: integer("bucket_ts").notNull(),
		ok: integer("ok").notNull().default(0),
		fail: integer("fail").notNull().default(0),
		latSum: real("lat_sum").notNull().default(0),
		latMax: real("lat_max"),
		hist: text("hist", { mode: "json" }).$type<number[]>().notNull(),
	},
	(table) => [
		primaryKey({ columns: [table.targetId, table.bucketTs] }),
		index("connectivity_result_bucket_idx").on(table.bucketTs),
	],
);

/** Connectivity monitor (0036): outage records; `scope` is `internet` or a target id, `endedAt` is null while it goes on. */
export const connectivityOutage = sqliteTable(
	"connectivity_outage",
	{
		id: text("id").primaryKey(),
		scope: text("scope").notNull(),
		startedAt: integer("started_at").notNull(),
		endedAt: integer("ended_at"),
		targets: text("targets", { mode: "json" })
			.$type<{ id: string; name: string }[]>()
			.notNull(),
		note: text("note"),
	},
	(table) => [
		index("connectivity_outage_scope_idx").on(table.scope, table.startedAt),
		index("connectivity_outage_started_idx").on(table.startedAt),
	],
);

/** Speed test (0057): one row per run; `scores` and `points` are JSON, `points` is nulled after 90 days. */
export const speedtestRun = sqliteTable(
	"speedtest_run",
	{
		id: text("id").primaryKey(),
		startedAt: integer("started_at").notNull(),
		finishedAt: integer("finished_at"),
		trigger: text("trigger").$type<SpeedtestTrigger>().notNull(),
		status: text("status").$type<SpeedtestStatus>().notNull(),
		error: text("error"),
		downBps: real("down_bps"),
		upBps: real("up_bps"),
		latencyMs: real("latency_ms"),
		jitterMs: real("jitter_ms"),
		latencyDownMs: real("latency_down_ms"),
		jitterDownMs: real("jitter_down_ms"),
		latencyUpMs: real("latency_up_ms"),
		jitterUpMs: real("jitter_up_ms"),
		loss: real("loss"),
		lossReason: text("loss_reason"),
		ipVersion: integer("ip_version").$type<4 | 6>(),
		colo: text("colo"),
		coloCity: text("colo_city"),
		coloLat: real("colo_lat"),
		coloLon: real("colo_lon"),
		city: text("city"),
		country: text("country"),
		asn: text("asn"),
		publicIp: text("public_ip"),
		clientLat: real("client_lat"),
		clientLon: real("client_lon"),
		bytesDown: integer("bytes_down"),
		bytesUp: integer("bytes_up"),
		scores: text("scores", { mode: "json" }).$type<SpeedtestScores>(),
		points: text("points", { mode: "json" }).$type<SpeedtestPoints>(),
	},
	(table) => [index("speedtest_run_started_idx").on(table.startedAt)],
);

/** Network app (0058): one row per MAC address; `name` is the owner's, `autoName` comes from the network. */
export const lanDevice = sqliteTable(
	"lan_device",
	{
		mac: text("mac").primaryKey(),
		name: text("name"),
		autoName: text("auto_name"),
		autoSource: text("auto_source").$type<"dns" | "mdns" | "netbios">(),
		maker: text("maker"),
		kind: text("kind").$type<LanDeviceKind>(),
		note: text("note"),
		pinned: integer("pinned", { mode: "boolean" }).notNull().default(false),
		manual: integer("manual", { mode: "boolean" }).notNull().default(false),
		known: integer("known", { mode: "boolean" }).notNull().default(false),
		privateMac: integer("private_mac", { mode: "boolean" })
			.notNull()
			.default(false),
		firstSeen: integer("first_seen").notNull(),
		lastSeen: integer("last_seen"),
		lastIpv4: text("last_ipv4"),
		ipv6: text("ipv6", { mode: "json" }).$type<string[]>(),
		graphX: real("graph_x"),
		graphY: real("graph_y"),
		namesCheckedAt: integer("names_checked_at"),
	},
	(table) => [index("lan_device_last_seen_idx").on(table.lastSeen)],
);

/** Network app (0058): a stretch of time a device was online; `to` is null while it still is. */
export const lanPresence = sqliteTable(
	"lan_presence",
	{
		id: integer("id").primaryKey({ autoIncrement: true }),
		mac: text("mac").notNull(),
		from: integer("from").notNull(),
		to: integer("to"),
	},
	(table) => [index("lan_presence_mac_from_idx").on(table.mac, table.from)],
);

// The Assistant (migration 0038, apps/server/drizzle/0038_assistant.sql; spec 4). One chat per row; `state` is the state of its
// active run or `idle`. Costs are micro-dollars.

/** A chat with the Assistant. */
export const assistantChat = sqliteTable(
	"assistant_chat",
	{
		id: text("id").primaryKey(),
		title: text("title").notNull(),
		model: text("model").notNull(),
		level: text("level").notNull(),
		state: text("state").notNull().default("idle"),
		costMicros: integer("cost_micros").notNull().default(0),
		needsYou: integer("needs_you", { mode: "boolean" })
			.notNull()
			.default(false),
		/** The machine names the owner gave "Allow for this chat" (spec 3). */
		grantedMachines: text("granted_machines", { mode: "json" })
			.$type<string[]>()
			.notNull()
			.default([]),
		/** The owner gave "Allow for this conversation" for web access (migration 0042). */
		webGranted: integer("web_granted", { mode: "boolean" })
			.notNull()
			.default(false),
		/** The message the chat continues from. */
		leafId: text("leaf_id"),
		createdAt: integer("created_at").notNull(),
		updatedAt: integer("updated_at").notNull(),
	},
	(table) => [index("assistant_chat_updated_idx").on(table.updatedAt)],
);

/** One message of a chat; the UI message parts are in `content`. Messages form a tree through `parentId`. */
export const assistantMessage = sqliteTable(
	"assistant_message",
	{
		id: text("id").primaryKey(),
		chatId: text("chat_id")
			.notNull()
			.references(() => assistantChat.id, { onDelete: "cascade" }),
		parentId: text("parent_id"),
		role: text("role").notNull(),
		content: text("content", { mode: "json" })
			.$type<Array<{ type: string } & Record<string, unknown>>>()
			.notNull()
			.default([]),
		status: text("status").notNull(),
		runId: text("run_id"),
		createdAt: integer("created_at").notNull(),
	},
	(table) => [
		index("assistant_message_chat_created_idx").on(
			table.chatId,
			table.createdAt,
		),
	],
);

/** One run of a chat. At most one run is active in the server (the run slot). */
export const assistantRun = sqliteTable(
	"assistant_run",
	{
		id: text("id").primaryKey(),
		chatId: text("chat_id")
			.notNull()
			.references(() => assistantChat.id, { onDelete: "cascade" }),
		state: text("state").notNull(),
		steps: integer("steps").notNull().default(0),
		startedAt: integer("started_at").notNull(),
		endedAt: integer("ended_at"),
	},
	(table) => [
		index("assistant_run_chat_started_idx").on(table.chatId, table.startedAt),
		index("assistant_run_state_idx").on(table.state),
	],
);

/** The tokens and the cost of one model call. A row outlives its chat (`chatId` is cleared), so the month's total never drops. */
export const assistantUsage = sqliteTable(
	"assistant_usage",
	{
		id: text("id").primaryKey(),
		chatId: text("chat_id").references(() => assistantChat.id, {
			onDelete: "set null",
		}),
		runId: text("run_id"),
		model: text("model").notNull(),
		inputTokens: integer("input_tokens").notNull().default(0),
		outputTokens: integer("output_tokens").notNull().default(0),
		cacheWriteTokens: integer("cache_write_tokens").notNull().default(0),
		cacheReadTokens: integer("cache_read_tokens").notNull().default(0),
		costMicros: integer("cost_micros").notNull(),
		/** `chat` for the Assistant's own calls, `maintenance` for changelog reports (0041). */
		source: text("source").notNull().default("chat"),
		createdAt: integer("created_at").notNull(),
	},
	(table) => [
		index("assistant_usage_chat_idx").on(table.chatId),
		index("assistant_usage_created_idx").on(table.createdAt),
	],
);

/** What the Assistant keeps across chats; `manual` marks the owner's own entries. */
export const assistantMemory = sqliteTable(
	"assistant_memory",
	{
		id: text("id").primaryKey(),
		text: text("text").notNull(),
		sourceChatId: text("source_chat_id").references(() => assistantChat.id, {
			onDelete: "set null",
		}),
		sourceTitle: text("source_title"),
		manual: integer("manual", { mode: "boolean" }).notNull().default(false),
		createdAt: integer("created_at").notNull(),
	},
	(table) => [index("assistant_memory_created_idx").on(table.createdAt)],
);

/** A file or image sent in a chat; `messageId` is null until the file goes with a message. */
export const assistantAttachment = sqliteTable(
	"assistant_attachment",
	{
		id: text("id").primaryKey(),
		chatId: text("chat_id")
			.notNull()
			.references(() => assistantChat.id, { onDelete: "cascade" }),
		messageId: text("message_id").references(() => assistantMessage.id, {
			onDelete: "set null",
		}),
		name: text("name").notNull(),
		mime: text("mime").notNull(),
		bytes: integer("bytes").notNull(),
		path: text("path").notNull(),
		createdAt: integer("created_at").notNull(),
	},
	(table) => [index("assistant_attachment_chat_idx").on(table.chatId)],
);

/** A screenshot of a machine taken for a step of a run; the PNG is at `path`. */
export const assistantShot = sqliteTable(
	"assistant_shot",
	{
		id: text("id").primaryKey(),
		chatId: text("chat_id")
			.notNull()
			.references(() => assistantChat.id, { onDelete: "cascade" }),
		runId: text("run_id"),
		machine: text("machine").notNull(),
		stepNo: integer("step_no").notNull(),
		width: integer("width").notNull(),
		height: integer("height").notNull(),
		bytes: integer("bytes").notNull(),
		path: text("path").notNull(),
		createdAt: integer("created_at").notNull(),
	},
	(table) => [
		index("assistant_shot_run_idx").on(table.runId),
		index("assistant_shot_chat_idx").on(table.chatId),
	],
);

/**
 * What neo last found out about the updates in one Debian VM (Maintenance M1). `status` is ok / failed / not-covered. A failed
 * collection keeps the earlier `osRelease`, `updates` and `dpkgStatus`. `dpkgStatus` is the VM's dpkg status file, gzipped.
 */
export const maintVmCheck = sqliteTable("maint_vm_check", {
	machineId: text("machine_id").primaryKey(),
	collectedAt: integer("collected_at").notNull(),
	/** The time of the last successful collection: how old `updates` is. Null before the first. */
	dataAt: integer("data_at"),
	status: text("status").notNull(),
	reason: text("reason"),
	osRelease: text("os_release", { mode: "json" }).$type<
		Record<string, string>
	>(),
	listsAgeMs: integer("lists_age_ms"),
	updates: text("updates", { mode: "json" }).$type<unknown[]>().notNull(),
	rebootRequired: integer("reboot_required", { mode: "boolean" })
		.notNull()
		.default(false),
	dpkgStatus: blob("dpkg_status", { mode: "buffer" }),
});

/**
 * A changelog risk report (Maintenance M3): one per group of waiting updates, keyed by the target and the hash of its update
 * set. `risk` is none / low / medium / high, or `unknown` without a verdict. For a report that is not `ok`, `summary` says why.
 * `read` is what the run looked at. Reports older than 180 days are deleted.
 */
export const changelogReport = sqliteTable(
	"changelog_report",
	{
		id: text("id").primaryKey(),
		targetKind: text("target_kind").notNull(),
		targetRef: text("target_ref").notNull(),
		title: text("title").notNull(),
		updateHash: text("update_hash").notNull(),
		status: text("status").notNull(),
		risk: text("risk").notNull(),
		summary: text("summary").notNull().default(""),
		breaking: text("breaking", { mode: "json" }).$type<string[]>().notNull(),
		actions: text("actions", { mode: "json" }).$type<string[]>().notNull(),
		sources: text("sources", { mode: "json" })
			.$type<{ url: string; note: string }[]>()
			.notNull(),
		read: text("read", { mode: "json" })
			.$type<{ items: number; bytes: number; notes: string[] }>()
			.notNull(),
		model: text("model"),
		inputTokens: integer("input_tokens").notNull().default(0),
		outputTokens: integer("output_tokens").notNull().default(0),
		webSearches: integer("web_searches").notNull().default(0),
		webFetches: integer("web_fetches").notNull().default(0),
		costMicros: integer("cost_micros").notNull().default(0),
		createdAt: integer("created_at").notNull(),
		jobId: text("job_id"),
	},
	(table) => [
		index("changelog_report_target_idx").on(
			table.targetKind,
			table.targetRef,
			table.createdAt,
		),
		index("changelog_report_created_idx").on(table.createdAt),
	],
);

/** One scan job of Trivy (Maintenance M2). `targets` is the outcome per target; `result`: running / ok / partial / failed. */
export const vulnScanRun = sqliteTable(
	"vuln_scan_run",
	{
		id: text("id").primaryKey(),
		startedAt: integer("started_at").notNull(),
		endedAt: integer("ended_at"),
		/** The build date of the vulnerability database the scan used. */
		dbDate: integer("db_date"),
		targets: text("targets", { mode: "json" }).$type<unknown[]>().notNull(),
		result: text("result").notNull(),
		jobId: text("job_id"),
		/** `all` (every target) or `targets` (a few). */
		scope: text("scope").notNull().default("all"),
	},
	(table) => [index("vuln_scan_run_started_idx").on(table.startedAt)],
);

/** One vulnerable package in one target; a scan that no longer reports it deletes the row. */
export const vulnFinding = sqliteTable(
	"vuln_finding",
	{
		targetKind: text("target_kind").notNull(),
		targetRef: text("target_ref").notNull(),
		pkg: text("pkg").notNull(),
		installed: text("installed").notNull(),
		fixed: text("fixed"),
		cve: text("cve").notNull(),
		severity: text("severity").notNull(),
		status: text("status").notNull(),
		firstSeen: integer("first_seen").notNull(),
		lastSeen: integer("last_seen").notNull(),
	},
	(table) => [
		primaryKey({
			columns: [table.targetKind, table.targetRef, table.pkg, table.cve],
		}),
		index("vuln_finding_cve_idx").on(table.cve),
	],
);

/** What is known about one vulnerability id: the same in every target. */
export const vulnDetail = sqliteTable("vuln_detail", {
	cve: text("cve").primaryKey(),
	title: text("title"),
	description: text("description"),
	cvssScore: real("cvss_score"),
	cvssVector: text("cvss_vector"),
	publishedAt: integer("published_at"),
	primaryUrl: text("primary_url"),
	/** At most 12 https links. */
	refs: text("refs", { mode: "json" }).$type<string[]>().notNull(),
	updatedAt: integer("updated_at").notNull(),
});

/** An id the owner hid for one target. */
export const vulnIgnore = sqliteTable(
	"vuln_ignore",
	{
		targetKind: text("target_kind").notNull(),
		targetRef: text("target_ref").notNull(),
		cve: text("cve").notNull(),
		note: text("note"),
		createdAt: integer("created_at").notNull(),
	},
	(table) => [
		primaryKey({ columns: [table.targetKind, table.targetRef, table.cve] }),
	],
);

/** The result of "Check new image", cached per remote digest. */
export const vulnImageCheck = sqliteTable("vuln_image_check", {
	remoteDigest: text("remote_digest").primaryKey(),
	/** The local image the comparison was made against. */
	localDigest: text("local_digest"),
	checkedAt: integer("checked_at").notNull(),
	fixes: text("fixes", { mode: "json" }).$type<string[]>().notNull(),
	stillAffected: text("still_affected", { mode: "json" })
		.$type<string[]>()
		.notNull(),
});

// ---- Network flows (migration 0043): what the Network tab shows and keeps ----

const flowCommon = {
	owner: text("owner").notNull(),
	direction: text("direction").notNull(),
	peerIp: text("peer_ip").notNull(),
	port: integer("port").notNull(),
	proto: text("proto").notNull(),
	ownerLabel: text("owner_label").notNull(),
	ownerKind: text("owner_kind").notNull(),
	peerName: text("peer_name").notNull(),
	nameSource: text("name_source").notNull(),
	bytesIn: integer("bytes_in").notNull().default(0),
	bytesOut: integer("bytes_out").notNull().default(0),
	connections: integer("connections").notNull().default(0),
	firstSeen: integer("first_seen").notNull(),
	lastSeen: integer("last_seen").notNull(),
	country: text("country"),
	asOrg: text("as_org"),
	lat: real("lat"),
	lon: real("lon"),
	lossy: integer("lossy").notNull().default(0),
};

/** Five minutes of one owner's traffic with one peer and service, kept 7 days. `peer_ip` `*` gathers the peers beyond the cap. */
export const flowBucket = sqliteTable(
	"flow_bucket",
	{
		bucket: integer("bucket").notNull(),
		...flowCommon,
		scope: text("scope").notNull(),
	},
	(table) => [
		primaryKey({
			columns: [
				table.bucket,
				table.owner,
				table.direction,
				table.peerIp,
				table.port,
				table.proto,
			],
		}),
		index("flow_bucket_owner_idx").on(table.owner, table.bucket),
		index("flow_bucket_peer_idx").on(table.peerIp, table.bucket),
	],
);

/** The same by day, kept 90 days; inbound keeps only the service and the scope (`peer_ip` is empty). */
export const flowDaily = sqliteTable(
	"flow_daily",
	{
		day: integer("day").notNull(),
		...flowCommon,
		scope: text("scope").notNull(),
	},
	(table) => [
		primaryKey({
			columns: [
				table.day,
				table.owner,
				table.direction,
				table.peerIp,
				table.port,
				table.proto,
				table.scope,
			],
		}),
		index("flow_daily_owner_idx").on(table.owner, table.day),
		index("flow_daily_peer_idx").on(table.peerIp, table.day),
	],
);

/** A destination key an owner has been seen to talk to, for the "new destination" badge. */
export const flowSeen = sqliteTable(
	"flow_seen",
	{
		owner: text("owner").notNull(),
		key: text("key").notNull(),
		basis: text("basis").notNull(),
		firstSeen: integer("first_seen").notNull(),
		lastSeen: integer("last_seen").notNull(),
		learned: integer("learned").notNull().default(0),
		dismissed: integer("dismissed").notNull().default(0),
	},
	(table) => [
		primaryKey({ columns: [table.owner, table.key] }),
		index("flow_seen_last_idx").on(table.lastSeen),
		index("flow_seen_first_idx").on(table.firstSeen),
	],
);

/** The owners whose new destinations are reported. */
export const flowAlert = sqliteTable("flow_alert", {
	owner: text("owner").primaryKey(),
	updatedAt: integer("updated_at").notNull(),
});

/** An image project: a folder under `<NEO_STACKS_ROOT>/.images/<name>/` that neo builds into `local/<name>` images. */
export const imageProject = sqliteTable(
	"image_project",
	{
		id: text("id").primaryKey(),
		name: text("name").notNull(),
		/** The Dockerfile, relative to the project folder. */
		dockerfile: text("dockerfile").notNull().default("Dockerfile"),
		/** Plain values only (they are visible in the image history). */
		buildArgs: text("build_args", { mode: "json" })
			.$type<Record<string, string>>()
			.notNull(),
		createdAt: integer("created_at").notNull(),
		updatedAt: integer("updated_at").notNull(),
		/** Where the files are; null is `<NEO_STACKS_ROOT>/.images/<name>`. */
		folder: text("folder"),
		/** The template of an app (`static`, `fullstack`, `api`, `blank`); null: the project is not an app. */
		appTemplate: text("app_template"),
		/** `local`; `offloading` while the move to the share runs (the app is fenced); `offloaded` to the share of the apps settings. */
		appState: text("app_state", { enum: ["local", "offloading", "offloaded"] })
			.notNull()
			.default("local"),
		/** The share an offloaded app's archive is on; null while it is local. */
		offloadShare: text("offload_share"),
		/** The last app tool, `container_exec` or file call on the app (epoch ms); the idle stop of its dev stack reads it. */
		lastActivityAt: integer("last_activity_at"),
	},
	(table) => [uniqueIndex("image_project_name_unique").on(table.name)],
);

/**
 * One build of an image project. `state` is queued / running / succeeded / failed / cancelled / removed (retention dropped the
 * tag). `filesCommit` is the project's files in `NEO_STACKS_STATE/.images/<project id>/files.git`.
 */
export const imageBuild = sqliteTable(
	"image_build",
	{
		id: text("id").primaryKey(),
		projectId: text("project_id").notNull(),
		number: integer("number").notNull(),
		state: text("state").notNull(),
		startedAt: integer("started_at"),
		finishedAt: integer("finished_at"),
		imageId: text("image_id"),
		sizeBytes: integer("size_bytes"),
		filesCommit: text("files_commit"),
		/** Why the files were not versioned. */
		filesNote: text("files_note"),
		jobId: text("job_id"),
		error: text("error"),
	},
	(table) => [
		uniqueIndex("image_build_project_number_unique").on(
			table.projectId,
			table.number,
		),
	],
);

/**
 * One thing auto-update can update (0046): a stack, an image project, a Debian VM, the host or a loose container. `ref` is the
 * stack id, the project id, the machine id, `host` or the container name. `overrides` are the item's own settings (absent or
 * null follows `setting.autoUpdate.defaults`). `holdReason` is null while the item is not held.
 */
export const autoUpdateItem = sqliteTable(
	"auto_update_item",
	{
		id: text("id").primaryKey(),
		kind: text("kind").notNull(),
		ref: text("ref").notNull(),
		name: text("name").notNull(),
		overrides: text("overrides", { mode: "json" })
			.$type<AutoUpdateOverrides>()
			.notNull()
			.default({}),
		holdReason: text("hold_reason"),
		heldAt: integer("held_at"),
		sudoCheck: text("sudo_check", { mode: "json" }).$type<SudoCheck>(),
		lastRunId: text("last_run_id"),
		lastRunAt: integer("last_run_at"),
		nextDue: integer("next_due"),
		createdAt: integer("created_at").notNull(),
		updatedAt: integer("updated_at").notNull(),
	},
	(table) => [
		uniqueIndex("auto_update_item_kind_ref_unique").on(table.kind, table.ref),
	],
);

/** One run of an auto-update item. `outcome` is null while the run goes. */
export const autoUpdateRun = sqliteTable(
	"auto_update_run",
	{
		id: text("id").primaryKey(),
		itemId: text("item_id")
			.notNull()
			.references(() => autoUpdateItem.id, { onDelete: "cascade" }),
		jobId: text("job_id"),
		startedAt: integer("started_at").notNull(),
		finishedAt: integer("finished_at"),
		outcome: text("outcome"),
		steps: text("steps", { mode: "json" }).$type<RunStep[]>().notNull(),
		held: text("held", { mode: "json" }).$type<HeldPart[]>().notNull(),
		safety: text("safety", { mode: "json" }).$type<SafetyRef>(),
		summary: text("summary").notNull().default(""),
		level: text("level"),
		rebootWaiting: integer("reboot_waiting", { mode: "boolean" })
			.notNull()
			.default(false),
		seen: integer("seen", { mode: "boolean" }).notNull().default(false),
	},
	(table) => [
		index("auto_update_run_item_idx").on(table.itemId, table.startedAt),
	],
);

/**
 * An API token (0047): what Claude Code (or another MCP client) signs in to `/mcp` with. Only the sha-256 hex of the token is
 * kept (`hash`); the plain token is shown once and never stored. `prefix` is the first 8 characters after `neo_`. The name is
 * unique among tokens that are not revoked.
 */
export const apiToken = sqliteTable(
	"api_token",
	{
		id: text("id").primaryKey(),
		name: text("name").notNull(),
		hash: text("hash").notNull(),
		prefix: text("prefix").notNull(),
		ceiling: text("ceiling").notNull(),
		allowShell: integer("allow_shell", { mode: "boolean" })
			.notNull()
			.default(false),
		expiresAt: integer("expires_at"),
		createdAt: integer("created_at").notNull(),
		lastUsedAt: integer("last_used_at"),
		lastSource: text("last_source"),
		revokedAt: integer("revoked_at"),
		/** `ApiTokenKind`: `mcp` (Claude Code), `drop-upload` (the iPhone Shortcut of neo Drop) or `memory-device` (a computer). */
		kind: text("kind").notNull().default("mcp"),
	},
	(table) => [
		uniqueIndex("api_token_hash_unique").on(table.hash),
		uniqueIndex("api_token_name_active_unique")
			.on(table.name)
			.where(sql`revoked_at IS NULL`),
	],
);

/** One call of a token (the newest 1000 per token are kept). `summary` never holds the raw input. */
export const apiTokenCall = sqliteTable(
	"api_token_call",
	{
		id: integer("id").primaryKey({ autoIncrement: true }),
		tokenId: text("token_id")
			.notNull()
			.references(() => apiToken.id, { onDelete: "cascade" }),
		at: integer("at").notNull(),
		tool: text("tool").notNull(),
		summary: text("summary").notNull(),
		outcome: text("outcome").notNull(),
		reason: text("reason"),
		source: text("source"),
	},
	(table) => [index("api_token_call_token_idx").on(table.tokenId, table.at)],
);

/**
 * One attempt to open the encrypted state volume (0054), imported from `/run/neo-unlock/attempts` when neo starts. `at` is epoch
 * ms; `result` is opened / wrong / busy / already-open / error. A line imported twice is one row. Never a password.
 */
export const unlockAttempt = sqliteTable(
	"unlock_attempts",
	{
		id: integer("id").primaryKey({ autoIncrement: true }),
		at: integer("at").notNull(),
		source: text("source").notNull(),
		result: text("result").notNull(),
	},
	(table) => [
		uniqueIndex("unlock_attempts_unique").on(
			table.at,
			table.source,
			table.result,
		),
		index("unlock_attempts_at_idx").on(table.at),
	],
);

/** One scan of one root of the Disk app (migrations 0048 and 0168). `tree` is the gzip of the pruned size tree. */
export const diskScan = sqliteTable(
	"disk_scan",
	{
		id: integer("id").primaryKey({ autoIncrement: true }),
		root: text("root").notNull(),
		kind: text("kind").notNull(),
		startedAt: integer("started_at").notNull(),
		finishedAt: integer("finished_at"),
		state: text("state").notNull(),
		totalDisk: integer("total_disk").notNull().default(0),
		totalSize: integer("total_size").notNull().default(0),
		files: integer("files").notNull().default(0),
		dirs: integer("dirs").notNull().default(0),
		unreadable: integer("unreadable").notNull().default(0),
		tree: blob("tree", { mode: "buffer" }),
		error: text("error"),
		/** JSON list of the mount points the walk did not enter. */
		skipped: text("skipped"),
		/** `nightly` (the 04:00 schedule) or `manual`. */
		origin: text("origin").notNull().default("manual"),
		/** `local` (this server) or the id of a box. */
		box: text("box").notNull().default("local"),
	},
	(table) => [
		index("disk_scan_root_idx").on(table.root, table.startedAt),
		index("disk_scan_box_root_idx").on(table.box, table.root, table.startedAt),
	],
);

/** One entry of the Drop history (migration 0053). `relPath` is under the Drop root; `text` is an inline text. */
export const dropItem = sqliteTable(
	"drop_item",
	{
		id: text("id").primaryKey(),
		kind: text("kind").notNull(),
		name: text("name").notNull(),
		size: integer("size").notNull().default(0),
		relPath: text("rel_path"),
		text: text("text"),
		originBy: text("origin_by").notNull(),
		originDeviceId: text("origin_device_id"),
		originRoomId: text("origin_room_id"),
		originLinkId: text("origin_link_id"),
		originLabel: text("origin_label"),
		createdAt: integer("created_at").notNull(),
		kept: integer("kept", { mode: "boolean" }).notNull().default(false),
		expiresAt: integer("expires_at"),
		deletedAt: integer("deleted_at"),
		/** The number of files of a folder item. */
		fileCount: integer("file_count"),
		/** A frozen copy made for a link (Share link in Files): not in the history, removed when no active link needs it. */
		hidden: integer("hidden", { mode: "boolean" }).notNull().default(false),
	},
	(table) => [
		index("drop_item_created_idx").on(table.createdAt),
		index("drop_item_expires_idx").on(table.expiresAt),
	],
);

/** A signed-in session that opened Drop: "Send to" lists these. */
export const dropDevice = sqliteTable(
	"drop_device",
	{
		id: text("id").primaryKey(),
		sessionId: text("session_id").notNull(),
		name: text("name").notNull(),
		userAgent: text("user_agent").notNull().default(""),
		createdAt: integer("created_at").notNull(),
		lastSeenAt: integer("last_seen_at").notNull(),
	},
	(table) => [uniqueIndex("drop_device_session_unique").on(table.sessionId)],
);

/** A resumable upload in progress. `owner` is `owner`, `link:<id>` or `room:<id>`. */
export const dropUpload = sqliteTable("drop_upload", {
	id: text("id").primaryKey(),
	owner: text("owner").notNull(),
	kind: text("kind").notNull(),
	name: text("name").notNull(),
	declaredSize: integer("declared_size").notNull(),
	received: integer("received").notNull().default(0),
	relPaths: text("rel_paths", { mode: "json" }).$type<
		{ path: string; size: number }[]
	>(),
	stagingDir: text("staging_dir").notNull(),
	createdAt: integer("created_at").notNull(),
	committedAt: integer("committed_at"),
	/** The item folder (`items/<itemId>`) a commit writes to, recorded before it writes: on a NAS only these are ever deleted. */
	itemId: text("item_id"),
});

/** A public link (D2): download of one item, or upload-only. Only the SHA-256 of the token is kept. */
export const dropLink = sqliteTable(
	"drop_link",
	{
		id: text("id").primaryKey(),
		tokenHash: text("token_hash").notNull(),
		kind: text("kind").notNull(),
		itemId: text("item_id"),
		title: text("title").notNull().default(""),
		passwordHash: text("password_hash"),
		expiresAt: integer("expires_at").notNull(),
		capBytes: integer("cap_bytes"),
		usedBytes: integer("used_bytes").notNull().default(0),
		uses: integer("uses").notNull().default(0),
		lastUsedAt: integer("last_used_at"),
		revokedAt: integer("revoked_at"),
		createdAt: integer("created_at").notNull(),
	},
	(table) => [uniqueIndex("drop_link_token_hash_unique").on(table.tokenHash)],
);

/** An item the owner sent to one device, and when that device said it got it (migration 0165). */
export const dropSend = sqliteTable(
	"drop_send",
	{
		itemId: text("item_id").notNull(),
		deviceId: text("device_id").notNull(),
		deviceName: text("device_name").notNull(),
		fromId: text("from_id").notNull(),
		fromName: text("from_name").notNull(),
		sentAt: integer("sent_at").notNull(),
		arrivedAt: integer("arrived_at"),
	},
	(table) => [primaryKey({ columns: [table.itemId, table.deviceId] })],
);

/** Which items the hidden copy of a link of several files was made from (migration 0165). */
export const dropCopySource = sqliteTable(
	"drop_copy_source",
	{
		copyId: text("copy_id").notNull(),
		itemId: text("item_id").notNull(),
	},
	(table) => [
		primaryKey({ columns: [table.copyId, table.itemId] }),
		index("drop_copy_source_item_idx").on(table.itemId),
	],
);

/** How often the file of a link was taken whole, and when last (migration 0165). A number and a time, nothing about who. */
export const dropLinkStat = sqliteTable("drop_link_stat", {
	linkId: text("link_id").primaryKey(),
	downloads: integer("downloads").notNull().default(0),
	lastDownloadAt: integer("last_download_at"),
});

/** A live shared room (D3). */
export const dropRoom = sqliteTable(
	"drop_room",
	{
		id: text("id").primaryKey(),
		tokenHash: text("token_hash").notNull(),
		title: text("title").notNull().default(""),
		passwordHash: text("password_hash"),
		expiresAt: integer("expires_at").notNull(),
		capBytes: integer("cap_bytes").notNull(),
		usedBytes: integer("used_bytes").notNull().default(0),
		directAllowed: integer("direct_allowed", { mode: "boolean" })
			.notNull()
			.default(false),
		closedAt: integer("closed_at"),
		createdAt: integer("created_at").notNull(),
	},
	(table) => [uniqueIndex("drop_room_token_hash_unique").on(table.tokenHash)],
);

export const dropRoomMember = sqliteTable(
	"drop_room_member",
	{
		id: text("id").primaryKey(),
		roomId: text("room_id").notNull(),
		label: text("label").notNull(),
		joinedAt: integer("joined_at").notNull(),
		lastSeenAt: integer("last_seen_at").notNull(),
	},
	(table) => [index("drop_room_member_room_idx").on(table.roomId)],
);

/** One probed video file of a Jellyfin stack's media binds (migration 0052, TV versions). */
export const mediaItem = sqliteTable(
	"media_item",
	{
		id: text("id").primaryKey(),
		stack: text("stack").notNull(),
		/** The host folder of the bind. */
		bindHost: text("bind_host").notNull(),
		/** The path of the file below the bind. */
		relPath: text("rel_path").notNull(),
		size: integer("size").notNull(),
		mtimeMs: integer("mtime_ms").notNull(),
		probeJson: text("probe_json").notNull(),
		verdictJson: text("verdict_json").notNull(),
		/** needs, queued, converting, done, failed, plays or refused. */
		status: text("status").notNull(),
		statusDetail: text("status_detail"),
		/** 0-1 while converting. */
		progress: real("progress"),
		queuedAt: integer("queued_at"),
		/** The job that was writing a .part file for this row; only such a .part is removed by a later attempt. */
		partJob: text("part_job"),
		updatedAt: integer("updated_at").notNull(),
	},
	(table) => [
		uniqueIndex("media_item_path_idx").on(
			table.stack,
			table.bindHost,
			table.relPath,
		),
		index("media_item_status_idx").on(table.stack, table.status),
	],
);

/** Sign-in per network (0059): a browser the owner approved. Only the hash of its cookie is stored; a revoked device keeps its row. */
export const loginDevice = sqliteTable(
	"login_device",
	{
		id: text("id").primaryKey(),
		tokenHash: text("token_hash").notNull(),
		name: text("name").notNull(),
		createdAt: integer("created_at").notNull(),
		approvedAt: integer("approved_at").notNull(),
		approvedVia: text("approved_via")
			.notNull()
			.$type<"button" | "cli" | "device">(),
		lastSeenAt: integer("last_seen_at"),
		lastNetwork: text("last_network").$type<Network>(),
		revokedAt: integer("revoked_at"),
		/** The device that approved this one (`approved_via` is `device`). Revoking that one changes nothing here. */
		approvedBy: text("approved_by"),
	},
	(table) => [
		uniqueIndex("login_device_token_hash_unique").on(table.tokenHash),
	],
);

/**
 * The browsers that ask to be let in (0159) and how each was answered. `state` leaves `waiting` once. Select the columns a
 * caller may see by name: `code` is for the command and the check of a typed code only, and is emptied once answered.
 */
export const loginRequest = sqliteTable(
	"login_request",
	{
		id: text("id").primaryKey(),
		challengeHash: text("challenge_hash").notNull(),
		ipHash: text("ip_hash").notNull(),
		ip: text("ip").notNull(),
		deviceName: text("device_name").notNull(),
		network: text("network").notNull().$type<Network>(),
		/** What answers at the server: the power button and the command, or the command only. */
		via: text("via").notNull().$type<"button" | "cli">(),
		/** The network offered the owner's devices when the browser asked. */
		devices: integer("devices", { mode: "boolean" }).notNull().default(false),
		method: text("method").notNull().$type<"password" | "passkey">(),
		passkeyId: text("passkey_id"),
		withCode: integer("with_code", { mode: "boolean" })
			.notNull()
			.default(false),
		code: text("code").notNull(),
		wrongCodes: integer("wrong_codes").notNull().default(0),
		wrongAt: integer("wrong_at"),
		/** Another browser asked while this one waited: the power button approves neither. */
		contested: integer("contested", { mode: "boolean" })
			.notNull()
			.default(false),
		state: text("state")
			.notNull()
			.default("waiting")
			.$type<"waiting" | "approved" | "refused" | "expired" | "too-many">(),
		createdAt: integer("created_at").notNull(),
		expiresAt: integer("expires_at").notNull(),
		answeredAt: integer("answered_at"),
		answeredVia: text("answered_via").$type<"device" | "button" | "cli">(),
		answeredDeviceId: text("answered_device_id"),
		takenAt: integer("taken_at"),
		pushedAt: integer("pushed_at"),
	},
	(table) => [
		index("login_request_state_idx").on(table.state, table.createdAt),
	],
);

/** Sign-in attempts counted for the account (0124, `auth/signin-limit.ts`): one row per known device or network. */
export const signinFailure = sqliteTable("signin_failure", {
	key: text("key").primaryKey(),
	failures: integer("failures").notNull(),
	lastAt: integer("last_at").notNull(),
});

// ---- notifications (refine round, B7) ----

/** A browser of the owner that turned on push for neo. The endpoint is the push service's address for it. */
export const pushSubscription = sqliteTable(
	"push_subscription",
	{
		id: text("id").primaryKey(),
		endpoint: text("endpoint").notNull(),
		p256dh: text("p256dh").notNull(),
		auth: text("auth").notNull(),
		name: text("name").notNull(),
		createdAt: integer("created_at").notNull(),
		lastOkAt: integer("last_ok_at"),
		lastError: text("last_error"),
		/** The approved device that turned it on (0159); null for one from before, until that browser claims it. */
		deviceId: text("device_id"),
	},
	(table) => [uniqueIndex("push_subscription_endpoint_idx").on(table.endpoint)],
);

/** Every attempt to tell the owner something, per channel. */
export const notificationLog = sqliteTable(
	"notification_log",
	{
		id: integer("id").primaryKey({ autoIncrement: true }),
		eventKey: text("event_key").notNull(),
		channel: text("channel", { enum: ["email", "push"] }).notNull(),
		at: integer("at").notNull(),
		result: text("result", {
			enum: ["sent", "failed", "rate-limited", "removed"],
		}).notNull(),
		error: text("error"),
	},
	(table) => [index("notification_log_at_idx").on(table.at)],
);

/** A condition that is on right now: one message when it begins, a reminder after 24 hours while it lasts. */
export const notificationState = sqliteTable("notification_state", {
	key: text("key").primaryKey(),
	since: integer("since").notNull(),
	lastSentAt: integer("last_sent_at"),
});

// ---- sleep when idle (scale-to-zero spec, 2026-11-22; stacks) ----

/** The switch and settings of one target and where it is now; a sleeping one keeps its row across restarts. */
export const sleepTarget = sqliteTable(
	"sleep_target",
	{
		kind: text("kind", { enum: ["stack"] }).notNull(),
		/** The stack id. */
		ref: text("ref").notNull(),
		enabled: integer("enabled", { mode: "boolean" }).notNull(),
		idleMinutes: integer("idle_minutes").$type<10 | 30 | 60 | 180>().notNull(),
		mode: text("mode", { enum: ["stop", "pause"] }).notNull(),
		readyPath: text("ready_path").notNull(),
		/** Seconds the app has to answer after its containers started. */
		readyTimeout: integer("ready_timeout").notNull(),
		ignorePaths: text("ignore_paths", { mode: "json" })
			.$type<string[]>()
			.notNull(),
		/** Who may wake it, per published URL (`SleepWakePolicy` by route slot). */
		policies: text("policies", { mode: "json" })
			.$type<Record<string, "auto" | "browser" | "click" | "never">>()
			.notNull(),
		state: text("state", {
			enum: ["awake", "sleeping", "asleep", "waking", "stopped"],
		}).notNull(),
		stateSince: integer("state_since").notNull(),
		lastActivityAt: integer("last_activity_at").notNull(),
		/** "Keep awake for 1 hour". */
		keepUntil: integer("keep_until").notNull().default(0),
		/** Why the last sleep or wake failed. */
		lastError: text("last_error"),
	},
	(table) => [primaryKey({ columns: [table.kind, table.ref] })],
);

/** Wake history, kept 30 days. */
export const sleepEvent = sqliteTable(
	"sleep_event",
	{
		id: integer("id").primaryKey({ autoIncrement: true }),
		kind: text("kind", { enum: ["stack"] }).notNull(),
		ref: text("ref").notNull(),
		at: integer("at").notNull(),
		event: text("event", {
			enum: [
				"slept",
				"woke",
				"wake-failed",
				"wake-refused",
				"sleep-failed",
				"started",
				"stopped",
			],
		}).notNull(),
		/** Where it came from: the tier of the request, or who did it. */
		tier: text("tier", {
			enum: [
				"public",
				"public-access",
				"lan",
				"tailnet",
				"owner",
				"automation",
				"idle",
				"outside",
			],
		}).notNull(),
		durationMs: integer("duration_ms").notNull().default(0),
	},
	(table) => [
		index("sleep_event_target_idx").on(table.kind, table.ref, table.at),
	],
);

// ---- App Store (docs/app-store.md) ----

/** One catalog: the commit and time of the last good refresh, and why the last attempt failed. */
export const catalogSource = sqliteTable("catalog_source", {
	source: text("source").primaryKey().$type<CatalogSource>(),
	commit: text("commit"),
	fetchedAt: integer("fetched_at"),
	error: text("error"),
	/** The templates the last good refresh could not convert. */
	failed: text("failed", { mode: "json" })
		.notNull()
		.default(sql`'[]'`)
		.$type<{ file: string; reason: string; key?: string }[]>(),
});

export const catalogApp = sqliteTable("catalog_app", {
	key: text("key").primaryKey(),
	source: text("source").notNull().$type<CatalogSource>(),
	upstreamCommit: text("upstream_commit"),
	/** The manifest neo made of the template; the only one an install reads. */
	manifest: text("manifest", { mode: "json" }).notNull().$type<CatalogApp>(),
	/** 0 for the apps of the first refresh: nothing is new then. */
	firstSeen: integer("first_seen").notNull(),
	removed: integer("removed", { mode: "boolean" }).notNull().default(false),
});

/** The owner's own icon of a stack; goes with the stack. */
export const stackIcon = sqliteTable("stack_icon", {
	stackId: text("stack_id").primaryKey(),
	bytes: blob("bytes", { mode: "buffer" }).notNull(),
	/** An `IconKind`, as read from the bytes. */
	kind: text("kind").notNull(),
	hash: text("hash").notNull(),
	updatedAt: integer("updated_at").notNull(),
});

/** What a stack was installed from: updates from the catalog need all of it. */
export const stackOrigin = sqliteTable("stack_origin", {
	stackId: text("stack_id").primaryKey(),
	key: text("key").notNull(),
	sourceHash: text("source_hash").notNull(),
	converterVersion: integer("converter_version").notNull(),
	upstreamCommit: text("upstream_commit").notNull(),
	compose: text("compose").notNull(),
	installedAt: integer("installed_at").notNull(),
});

// ---- Boxes (a second server that this panel runs) ----

/** An adopted box. The row is written only after the box said hello; its private keys are in the secret store. */
export const box = sqliteTable("box", {
	/** `box-` plus 8 hex digits; the id of the adoption it came from. */
	id: text("id").primaryKey(),
	name: text("name").notNull(),
	color: text("color").notNull(),
	address: text("address").notNull(),
	port: integer("port").notNull(),
	/** The pinned host key, `ssh-ed25519 AAAA...`. */
	hostKey: text("host_key").notNull(),
	/** The hash the agent sends as its machine id (never the machine id itself). */
	machineId: text("machine_id").notNull(),
	/** For Wake-on-LAN. */
	mac: text("mac"),
	release: text("release"),
	terminalEnabled: integer("terminal_enabled", { mode: "boolean" })
		.notNull()
		.default(true),
	createdAt: integer("created_at").notNull(),
	lastSeenAt: integer("last_seen_at"),
});

/** The one-time offer of a command that turns a host into a box. Only the hash of the secret is kept. */
export const boxAdoption = sqliteTable("box_adoption", {
	id: text("id").primaryKey(),
	secretHash: text("secret_hash").notNull(),
	expiresAt: integer("expires_at").notNull(),
	usedAt: integer("used_at"),
	name: text("name").notNull(),
	color: text("color").notNull(),
	controlPublic: text("control_public").notNull(),
	terminalPublic: text("terminal_public").notNull(),
	/** The packed release of this server that the box downloads (a name in the packages folder), and its SHA-256. */
	releaseFile: text("release_file").notNull(),
	releaseSha256: text("release_sha256").notNull(),
	/** The setup script exactly as its checksum in the command covers it. It holds no secret. */
	script: text("script").notNull(),
	/** `waiting`, `installing`, `connecting`, `done` or `failed`; `expired` is read from `expiresAt`. */
	state: text("state").notNull().default("waiting"),
	failure: text("failure"),
	createdAt: integer("created_at").notNull(),
});

/** The last list of the machines of a box (JSON), kept for the time the box is away. */
export const boxMachine = sqliteTable("box_machine", {
	boxId: text("box_id").primaryKey(),
	machines: text("machines").notNull(),
	seenAt: integer("seen_at").notNull(),
});

/** The last Docker lists of a box (each the JSON of one list, null while the box has not given it), kept for the time it is away. */
export const boxDocker = sqliteTable("box_docker", {
	boxId: text("box_id").primaryKey(),
	containers: text("containers"),
	images: text("images"),
	volumes: text("volumes"),
	networks: text("networks"),
	seenAt: integer("seen_at").notNull(),
});

/** Things a job left on a box other than this server, to be removed when the box is online (`boxes/leftovers.ts`). */
export const boxLeftover = sqliteTable(
	"box_leftover",
	{
		id: integer("id").primaryKey({ autoIncrement: true }),
		boxId: text("box_id").notNull(),
		/** `volume` or `machine`. */
		kind: text("kind").notNull(),
		pool: text("pool").notNull().default(""),
		name: text("name").notNull(),
		uuid: text("uuid"),
		jobId: text("job_id").notNull(),
		createdAt: integer("created_at").notNull(),
		attempts: integer("attempts").notNull().default(0),
		lastError: text("last_error"),
		/** What the job's machine looked like when it was made (a hash of the definition); null when the job never saw it. */
		stamp: text("stamp"),
		/** Why the server keeps this thing instead of removing it (null while it may still remove it). */
		held: text("held"),
	},
	(t) => [
		uniqueIndex("box_leftover_thing").on(t.boxId, t.kind, t.pool, t.name),
	],
);

/** The original of a machine that was moved to another box: kept, and reserving its name and volumes (`machines/originals.ts`). */
export const machineOriginal = sqliteTable(
	"machine_original",
	{
		uuid: text("uuid").primaryKey(),
		name: text("name").notNull(),
		fromBox: text("from_box").notNull(),
		toBox: text("to_box").notNull(),
		xml: text("xml").notNull().default(""),
		/** JSON: `[{pool, volume, bytes}]` of the source (the same names on the target). */
		volumes: text("volumes").notNull().default("[]"),
		bytes: integer("bytes").notNull().default(0),
		movedAt: integer("moved_at").notNull(),
		/** copying, moving, undoing, kept, going-back, deleting. */
		state: text("state").notNull().default("copying"),
		jobId: text("job_id"),
		startAfter: integer("start_after").notNull().default(0),
		autostart: integer("autostart").notNull().default(0),
		/** JSON: `[{pool, volume}]` the move made on the target before the machine was defined there. */
		targetCreated: text("target_created").notNull().default("[]"),
		/** JSON: `{file: SHA-256}`, the UEFI and TPM files the target held for the machine before the move staged its own. */
		firmwareBefore: text("firmware_before").notNull().default("{}"),
	},
	(t) => [uniqueIndex("machine_original_name").on(t.name)],
);

// ---- Hardware check (a check of a box's memory, disk, processor and network) ----

/** One check of one box. `result` is the parsed result as JSON, never the raw report. */
export const hwCheck = sqliteTable(
	"hw_check",
	{
		id: text("id").primaryKey(),
		/** `local` or a box id. */
		box: text("box").notNull(),
		/** The box's name when the check ran. */
		boxName: text("box_name").notNull(),
		/** `running`, `succeeded`, `failed`, `cancelled` or `interrupted`. */
		state: text("state").notNull(),
		/** JSON array of the parts asked for. */
		parts: text("parts").notNull(),
		disk: text("disk").notNull(),
		verdict: text("verdict"),
		result: text("result"),
		message: text("message"),
		actor: text("actor"),
		startedAt: integer("started_at").notNull(),
		endedAt: integer("ended_at"),
	},
	(t) => [index("hw_check_box_started").on(t.box, t.startedAt)],
);

// ---- History of the process overview (Activity > Processes): the biggest users of each minute, 7 days ----

/** One minute that was recorded. `minute` is its start by the wall clock, in ms. */
export const processRecorded = sqliteTable("process_recorded", {
	minute: integer("minute").primaryKey(),
	/** How much of the minute was measured. */
	seconds: integer("seconds").notNull(),
	/** Of it: seconds the share counters cover, and seconds the processes were compared with the look before. */
	shareSeconds: integer("share_seconds").notNull().default(0),
	processSeconds: integer("process_seconds").notNull().default(0),
	/** Not every process or open file could be looked at. */
	processesPartial: integer("processes_partial", { mode: "boolean" })
		.notNull()
		.default(false),
	/** What the server's own drives read and wrote in it. */
	diskBytes: integer("disk_bytes").notNull().default(0),
});

/** One share group that had any request in a minute, with who was judged to cause it. */
export const shareMinute = sqliteTable(
	"share_minute",
	{
		minute: integer("minute").notNull(),
		share: text("share").notNull(),
		readBytes: integer("read_bytes").notNull(),
		writeBytes: integer("write_bytes").notNull(),
		dataOps: integer("data_ops").notNull(),
		listOps: integer("list_ops").notNull(),
		checkOps: integer("check_ops").notNull(),
		neodChecks: integer("neod_checks").notNull().default(0),
		named: text("named", { enum: ["likely", "possible", "nobody"] }).notNull(),
		/** Holders, or their bytes, may be missing: "nobody" then means "not known". */
		partial: integer("partial", { mode: "boolean" }).notNull().default(false),
	},
	(t) => [primaryKey({ columns: [t.minute, t.share] })],
);

/** A program in one app, one of the biggest users of a minute. `command` is masked; `nas` holds file names. */
export const processMinute = sqliteTable(
	"process_minute",
	{
		minute: integer("minute").notNull(),
		appKind: text("app_kind", {
			enum: [
				"stack",
				"container",
				"vm",
				"service",
				"host",
				"kernel",
				"unknown",
			],
		}).notNull(),
		app: text("app").notNull(),
		service: text("service"),
		program: text("program").notNull(),
		processes: integer("processes").notNull().default(1),
		command: text("command"),
		readBytes: integer("read_bytes").notNull(),
		writeBytes: integer("write_bytes").notNull(),
		netRxBytes: integer("net_rx_bytes").notNull().default(0),
		netTxBytes: integer("net_tx_bytes").notNull().default(0),
		cpuMs: integer("cpu_ms").notNull().default(0),
		nas: text("nas", { mode: "json" }).$type<HistoryNas[]>(),
	},
	(t) => [index("process_minute_minute").on(t.minute)],
);

/** `processRecorded` of a second box (migration 0160): no share counters, the panel mounts nothing there. */
export const processBoxRecorded = sqliteTable(
	"process_box_recorded",
	{
		box: text("box").notNull(),
		minute: integer("minute").notNull(),
		seconds: integer("seconds").notNull(),
		processSeconds: integer("process_seconds").notNull().default(0),
		processesPartial: integer("processes_partial", { mode: "boolean" })
			.notNull()
			.default(false),
		diskBytes: integer("disk_bytes").notNull().default(0),
	},
	(t) => [primaryKey({ columns: [t.box, t.minute] })],
);

/** `processMinute` of a second box (migration 0160). */
export const processBoxMinute = sqliteTable(
	"process_box_minute",
	{
		box: text("box").notNull(),
		minute: integer("minute").notNull(),
		appKind: text("app_kind", {
			enum: [
				"stack",
				"container",
				"vm",
				"service",
				"host",
				"kernel",
				"unknown",
			],
		}).notNull(),
		app: text("app").notNull(),
		service: text("service"),
		program: text("program").notNull(),
		processes: integer("processes").notNull().default(1),
		command: text("command"),
		readBytes: integer("read_bytes").notNull(),
		writeBytes: integer("write_bytes").notNull(),
		netRxBytes: integer("net_rx_bytes").notNull().default(0),
		netTxBytes: integer("net_tx_bytes").notNull().default(0),
		cpuMs: integer("cpu_ms").notNull().default(0),
		nas: text("nas", { mode: "json" }).$type<HistoryNas[]>(),
	},
	(t) => [index("process_box_minute_minute").on(t.box, t.minute)],
);

// ---- Saved ssh servers (Terminal > Servers) ----

/** One saved server. No column holds a password or a private key: both are sealed in the secret store. */
export const sshServer = sqliteTable(
	"ssh_server",
	{
		/** `srv-` and 8 hex digits: also the terminal target. */
		id: text("id").primaryKey(),
		name: text("name").notNull(),
		address: text("address").notNull(),
		port: integer("port").notNull().default(22),
		user: text("user").notNull(),
		jumpId: text("jump_id"),
		hostKeyType: text("host_key_type"),
		hostKeyFingerprint: text("host_key_fingerprint"),
		/** The pinned host key, `ssh-ed25519 AAAA...`. */
		hostKey: text("host_key"),
		hostKeyTrustedAt: integer("host_key_trusted_at"),
		signIn: text("sign_in", { enum: ["key", "password"] })
			.notNull()
			.default("key"),
		keySource: text("key_source", { enum: ["own", "vault"] })
			.notNull()
			.default("own"),
		/** The row id of the key in Security & keys (not its name: a new key of the same name is another key). */
		vaultKeyId: text("vault_key_id"),
		keyInstalledAt: integer("key_installed_at"),
		passwordSavedAt: integer("password_saved_at"),
		/** Grows with every save, clearing and "Try again" of the saved password. */
		passwordEpoch: integer("password_epoch").notNull().default(0),
		passwordRefusedAt: integer("password_refused_at"),
		passwordRefusedReason: text(
			"password_refused_reason",
		).$type<PasswordRefusal>(),
		keep: text("keep", { enum: ["auto", "neod"] })
			.notNull()
			.default("auto"),
		tmuxPresent: integer("tmux_present", { mode: "boolean" }),
		tmuxCheckedAt: integer("tmux_checked_at"),
		colour: text("colour").notNull().default("blue"),
		groupName: text("group_name"),
		lastAt: integer("last_at"),
		lastOk: integer("last_ok", { mode: "boolean" }),
		lastText: text("last_text"),
		createdAt: integer("created_at").notNull(),
		updatedAt: integer("updated_at").notNull(),
	},
	(table) => [
		uniqueIndex("ssh_server_name_idx").on(sql`${table.name} COLLATE NOCASE`),
	],
);

// Sign in to apps with neod (migration 0096, feature `app-login`). Storage kind of the three tables: neod, part of the
// encrypted self backup.

/** The owner (exactly one, the database sees to it) and the guests, who sign in to apps and never to neod. */
export const appPerson = sqliteTable(
	"app_person",
	{
		/** Random and never reused: the `sub` an app sees. */
		id: text("id").primaryKey(),
		kind: text("kind", { enum: ["owner", "guest"] }).notNull(),
		shortName: text("short_name").notNull(),
		email: text("email"),
		displayName: text("display_name").notNull().default(""),
		state: text("state", {
			enum: ["invited", "active", "off", "removed"],
		}).notNull(),
		createdAt: integer("created_at").notNull(),
		/** 0 on the owner: the short name has not been set yet. */
		updatedAt: integer("updated_at").notNull(),
		/** What a guest's passkeys carry: random, and not the id apps see. Null on the owner. */
		userHandle: text("user_handle"),
		/** A restore of neod passed over this guest: their passkeys are as in the backup. Null once switched on again. */
		restoredAt: integer("restored_at"),
	},
	(table) => [
		uniqueIndex("app_person_owner_idx")
			.on(table.kind)
			.where(sql`${table.kind} = 'owner'`),
		uniqueIndex("app_person_short_name_idx").on(
			sql`${table.shortName} COLLATE NOCASE`,
		),
		uniqueIndex("app_person_email_idx").on(sql`${table.email} COLLATE NOCASE`),
	],
);

/** An address that asks neod who is there, by the owner of its route: routes are deleted and made again. */
export const appClient = sqliteTable(
	"app_client",
	{
		id: text("id").primaryKey(),
		ownerKind: text("owner_kind").notNull(),
		ownerRef: text("owner_ref").notNull(),
		ownerSlot: text("owner_slot").notNull().default(""),
		name: text("name").notNull(),
		/** `LoginPolicy`, parsed again by whoever reads it. */
		policy: text("policy", { mode: "json" }).notNull().$type<unknown>(),
		enabled: integer("enabled", { mode: "boolean" }).notNull().default(false),
		/** The owner's word that ports neod cannot see do not matter here (a machine, a device). */
		portsConfirmed: integer("ports_confirmed", { mode: "boolean" })
			.notNull()
			.default(false),
		createdAt: integer("created_at").notNull(),
		updatedAt: integer("updated_at").notNull(),
	},
	(table) => [
		uniqueIndex("app_client_owner_idx").on(
			table.ownerKind,
			table.ownerRef,
			table.ownerSlot,
		),
	],
);

/** A link that sets up a guest's passkey, once. Only the hash of its secret is stored. */
export const appInvite = sqliteTable(
	"app_invite",
	{
		id: text("id").primaryKey(),
		personId: text("person_id")
			.notNull()
			.references(() => appPerson.id, { onDelete: "cascade" }),
		secretHash: text("secret_hash").notNull(),
		createdAt: integer("created_at").notNull(),
		expiresAt: integer("expires_at").notNull(),
		usedAt: integer("used_at"),
	},
	(table) => [
		uniqueIndex("app_invite_secret_idx").on(table.secretHash),
		index("app_invite_person_idx").on(table.personId),
	],
);

/** A guest's passkey. Never looked up together with the owner's (`passkey`). */
export const appPasskey = sqliteTable(
	"app_passkey",
	{
		id: text("id").primaryKey(),
		personId: text("person_id")
			.notNull()
			.references(() => appPerson.id, { onDelete: "cascade" }),
		credentialId: text("credential_id").notNull(),
		publicKey: blob("public_key", { mode: "buffer" }).notNull(),
		counter: integer("counter").notNull(),
		transports: text("transports", { mode: "json" }).$type<string[]>(),
		rpId: text("rp_id").notNull(),
		name: text("name").notNull(),
		createdAt: integer("created_at").notNull(),
		lastUsedAt: integer("last_used_at"),
		lastUsedNetwork: text("last_used_network").$type<Network>(),
	},
	(table) => [
		uniqueIndex("app_passkey_credential_idx").on(table.credentialId),
		index("app_passkey_person_idx").on(table.personId),
	],
);

/** A guest's sign-in on the sign-in host, made by one passkey and ended with it. Only the hash of its token is stored. */
export const appSession = sqliteTable(
	"app_session",
	{
		id: text("id").primaryKey(),
		tokenHash: text("token_hash").notNull(),
		personId: text("person_id")
			.notNull()
			.references(() => appPerson.id, { onDelete: "cascade" }),
		passkeyId: text("passkey_id")
			.notNull()
			.references(() => appPasskey.id, { onDelete: "cascade" }),
		network: text("network").notNull().$type<Network>(),
		userAgent: text("user_agent").notNull().default(""),
		createdAt: integer("created_at").notNull(),
		expiresAt: integer("expires_at").notNull(),
	},
	(table) => [
		uniqueIndex("app_session_token_idx").on(table.tokenHash),
		index("app_session_person_idx").on(table.personId),
	],
);

/** Which guest may open which address, by the owner of its route: routes are deleted and made again. */
export const appAccess = sqliteTable(
	"app_access",
	{
		personId: text("person_id")
			.notNull()
			.references(() => appPerson.id, { onDelete: "cascade" }),
		ownerKind: text("owner_kind").notNull(),
		ownerRef: text("owner_ref").notNull(),
		ownerSlot: text("owner_slot").notNull().default(""),
		createdAt: integer("created_at").notNull(),
	},
	(table) => [
		primaryKey({
			columns: [
				table.personId,
				table.ownerKind,
				table.ownerRef,
				table.ownerSlot,
			],
		}),
	],
);

/**
 * The owner's leave for one conversation of the Assistant to use one app (`app-login`). No reference to the address or the
 * session: the record stays when they go, and whether a leave runs is asked every time.
 */
export const appAssistantAccess = sqliteTable("app_assistant_access", {
	id: text("id").primaryKey(),
	/** The `app_client` of the address at the OK: another one, and the leave is over. */
	clientId: text("client_id").notNull(),
	/** The owner's panel session that gave the leave: signing it out ends the leave. */
	sessionId: text("session_id").notNull(),
	chatId: text("chat_id").notNull(),
	/** The app's name, host and upstream as the owner was shown them. */
	name: text("name").notNull(),
	host: text("host").notNull(),
	upstream: text("upstream").notNull(),
	/** Whether the OK was confirmed with a passkey, which an address can ask for. */
	passkey: integer("passkey", { mode: "boolean" }).notNull(),
	createdAt: integer("created_at").notNull(),
	expiresAt: integer("expires_at").notNull(),
	endedAt: integer("ended_at"),
});

/** What the Assistant asked an app with a leave: written before it is sent. No query, header or body. */
export const appAssistantRequest = sqliteTable(
	"app_assistant_request",
	{
		id: integer("id").primaryKey(),
		accessId: text("access_id")
			.notNull()
			.references(() => appAssistantAccess.id, { onDelete: "cascade" }),
		at: integer("at").notNull(),
		method: text("method").notNull(),
		path: text("path").notNull(),
		status: integer("status"),
	},
	(table) => [index("app_assistant_request_access_idx").on(table.accessId)],
);

/** The cookie a browser holds for one host; only the hash of its value is stored. */
export const appGrant = sqliteTable(
	"app_grant",
	{
		id: text("id").primaryKey(),
		tokenHash: text("token_hash").notNull(),
		kind: text("kind", { enum: ["desktop", "login"] }).notNull(),
		personId: text("person_id")
			.notNull()
			.references(() => appPerson.id, { onDelete: "cascade" }),
		/** The owner's sign-in to neod; null for a guest, who has no row in `session`. */
		sessionId: text("session_id").references(() => session.id, {
			onDelete: "cascade",
		}),
		/** A guest's sign-in; null for the owner. */
		guestSessionId: text("guest_session_id").references(() => appSession.id, {
			onDelete: "cascade",
		}),
		/** For the one request of the Assistant with the owner's leave: never a browser's cookie. */
		assistantAccessId: text("assistant_access_id").references(
			() => appAssistantAccess.id,
			{ onDelete: "cascade" },
		),
		routeId: text("route_id").notNull(),
		clientId: text("client_id").references(() => appClient.id, {
			onDelete: "cascade",
		}),
		host: text("host").notNull(),
		subject: text("subject").notNull(),
		network: text("network").notNull().$type<Network>(),
		createdAt: integer("created_at").notNull(),
		expiresAt: integer("expires_at").notNull(),
		lastSeenAt: integer("last_seen_at").notNull(),
	},
	(table) => [
		uniqueIndex("app_grant_token_hash_idx").on(table.tokenHash),
		index("app_grant_session_idx").on(table.sessionId),
		index("app_grant_person_idx").on(table.personId),
		index("app_grant_expires_idx").on(table.expiresAt),
		index("app_grant_guest_session_idx").on(table.guestSessionId),
	],
);

/**
 * Memory (0150): sessions of Claude Code stored on neod. A project is what the owner answers for; `repositoryKey` makes the
 * clones of several computers one. `blocked`: No on all computers. Its key is in the secret store (`memoryKeyName`), its
 * sessions are sealed files; deleting the row takes answers, grants and session rows with it.
 */
export const memoryProject = sqliteTable(
	"memory_project",
	{
		id: text("id").primaryKey(),
		name: text("name").notNull(),
		repositoryKey: text("repository_key"),
		blocked: integer("blocked", { mode: "boolean" }).notNull().default(false),
		createdAt: integer("created_at").notNull(),
		/** "Keep to itself": nothing of the project reaches another. */
		apart: integer("apart", { mode: "boolean" }).notNull().default(false),
	},
	(table) => [
		index("memory_project_repository_key_idx").on(table.repositoryKey),
	],
);

/** A computer with access; `tokenId` is its `api_token` of kind `memory-device`. */
export const memoryDevice = sqliteTable(
	"memory_device",
	{
		id: text("id").primaryKey(),
		name: text("name").notNull(),
		/** `MemoryPlatform`. */
		platform: text("platform").notNull(),
		tokenId: text("token_id").notNull(),
		createdAt: integer("created_at").notNull(),
		lastSeenAt: integer("last_seen_at"),
		revokedAt: integer("revoked_at"),
		/** How many rows the computer last said still wait there. */
		waiting: integer("waiting"),
	},
	(table) => [uniqueIndex("memory_device_token_unique").on(table.tokenId)],
);

/** The list a computer ticked with the `neod` command, until the owner confirms it. */
export const memoryList = sqliteTable("memory_list", {
	deviceId: text("device_id")
		.primaryKey()
		.references(() => memoryDevice.id, { onDelete: "cascade" }),
	id: text("id").notNull(),
	createdAt: integer("created_at").notNull(),
	/** JSON of `MemoryListItem[]`. */
	items: text("items").notNull(),
	/** `MemoryListState`. */
	state: text("state").notNull(),
	/** It took the place of a list that still waited. */
	replaced: integer("replaced", { mode: "boolean" }).notNull(),
	/** JSON of the folder ids whose claude-mem notes are still to be imported. */
	notes: text("notes"),
});

/** What the owner said for one folder (`localId`) of one computer. */
export const memoryAnswer = sqliteTable(
	"memory_answer",
	{
		projectId: text("project_id")
			.notNull()
			.references(() => memoryProject.id, { onDelete: "cascade" }),
		deviceId: text("device_id")
			.notNull()
			.references(() => memoryDevice.id, { onDelete: "cascade" }),
		localId: text("local_id").notNull(),
		/** Null: asked, not answered. */
		answer: text("answer").$type<MemoryAnswer>(),
		older: integer("older", { mode: "boolean" }),
		/** Rises with every change of the answer. */
		revision: integer("revision").notNull().default(0),
		decidedAt: integer("decided_at"),
		/** Where the answer was given. */
		decidedIn: text("decided_in", { enum: ["device", "app"] }),
		/** A Yes was taken back and the owner has not said whether to keep or delete what is stored. */
		keepPending: integer("keep_pending", { mode: "boolean" })
			.notNull()
			.default(false),
		/** The folder as the app shows it (the home folder as `~`), sent with a Yes. */
		folder: text("folder"),
		/** When the Yes in force began; a computer sends nothing written before it. */
		yesAt: integer("yes_at"),
		/** What a computer connected again holds back before it was asked here. */
		held: text("held", { enum: ["facts"] }),
		/** When neod last took an answer in, by its own clock. */
		takenAt: integer("taken_at"),
		/** When the owner last answered in neod. */
		appAt: integer("app_at"),
		/** How much the computer's other connections held this answer back when last looked at. */
		heldBy: integer("held_by"),
		/** A No held here once, this connection's own or another's. */
		wasNo: integer("was_no", { mode: "boolean" }),
	},
	(table) => [
		uniqueIndex("memory_answer_device_local_unique").on(
			table.deviceId,
			table.localId,
		),
		index("memory_answer_project_idx").on(table.projectId),
	],
);

/** The hashes of the installation ids a connection has said (`memory/installation.ts`). */
export const memoryInstallation = sqliteTable(
	"memory_installation",
	{
		deviceId: text("device_id")
			.notNull()
			.references(() => memoryDevice.id, { onDelete: "cascade" }),
		installation: text("installation").notNull(),
	},
	(table) => [primaryKey({ columns: [table.deviceId, table.installation] })],
);

/** The owner's "this is the same computer as …". */
export const memorySame = sqliteTable(
	"memory_same",
	{
		deviceId: text("device_id")
			.notNull()
			.references(() => memoryDevice.id, { onDelete: "cascade" }),
		asId: text("as_id")
			.notNull()
			.references(() => memoryDevice.id, { onDelete: "cascade" }),
	},
	(table) => [primaryKey({ columns: [table.deviceId, table.asId] })],
);

/** The owner let the answer of `byDevice` count for what another connection's holds back. */
export const memoryLift = sqliteTable(
	"memory_lift",
	{
		deviceId: text("device_id")
			.notNull()
			.references(() => memoryDevice.id, { onDelete: "cascade" }),
		localId: text("local_id").notNull(),
		byDevice: text("by_device")
			.notNull()
			.references(() => memoryDevice.id, { onDelete: "cascade" }),
		/** Up to what it counts: 1, all; 2, facts. */
		level: integer("level").notNull(),
		/** The revision of the answer it was said of; a later one counts again. */
		revision: integer("revision").notNull(),
	},
	(table) => [
		primaryKey({ columns: [table.deviceId, table.localId, table.byDevice] }),
		foreignKey({
			columns: [table.deviceId, table.localId],
			foreignColumns: [memoryAnswer.deviceId, memoryAnswer.localId],
		}).onDelete("cascade"),
	],
);

/** A further project a computer may search and read, besides those it sends. */
export const memoryGrant = sqliteTable(
	"memory_grant",
	{
		deviceId: text("device_id")
			.notNull()
			.references(() => memoryDevice.id, { onDelete: "cascade" }),
		projectId: text("project_id")
			.notNull()
			.references(() => memoryProject.id, { onDelete: "cascade" }),
	},
	(table) => [primaryKey({ columns: [table.deviceId, table.projectId] })],
);

/** One session of Claude Code; `externalId` is Claude Code's own id. */
export const memorySession = sqliteTable(
	"memory_session",
	{
		id: text("id").primaryKey(),
		projectId: text("project_id")
			.notNull()
			.references(() => memoryProject.id, { onDelete: "cascade" }),
		deviceId: text("device_id")
			.notNull()
			.references(() => memoryDevice.id),
		externalId: text("external_id").notNull(),
		title: text("title").notNull().default(""),
		startedAt: integer("started_at").notNull(),
		lastAt: integer("last_at").notNull(),
		/** Rows stored; also the highest number given. */
		rows: integer("rows").notNull().default(0),
		/** The length of the session's file that counts. */
		bytes: integer("bytes").notNull().default(0),
		/** How far the search index has read. */
		indexedRows: integer("indexed_rows").notNull().default(0),
	},
	(table) => [
		uniqueIndex("memory_session_project_external_device_unique").on(
			table.projectId,
			table.externalId,
			table.deviceId,
		),
		index("memory_session_device_idx").on(table.deviceId),
	],
);

/**
 * Memory's facts (0151). `sealed` holds the text and the quote, sealed with the project's fact key; no column holds a byte of
 * either. `projectId` null: a fact of no project.
 */
export const memoryFact = sqliteTable(
	"memory_fact",
	{
		id: text("id").primaryKey(),
		projectId: text("project_id").references(() => memoryProject.id, {
			onDelete: "cascade",
		}),
		kind: text("kind").$type<MemoryFactKind>().notNull(),
		level: text("level").$type<MemoryFactLevel>().notNull(),
		state: text("state").$type<MemoryFactState>().notNull(),
		origin: text("origin").$type<MemoryFactOrigin>().notNull(),
		pinned: integer("pinned", { mode: "boolean" }).notNull().default(false),
		sealed: blob("sealed", { mode: "buffer" }).notNull(),
		/** An HMAC of the text with the project's fact key: the same fact said again is found by it. */
		hash: text("hash").notNull(),
		happenedAt: integer("happened_at").notNull(),
		/** Since when it is no longer current. */
		endedAt: integer("ended_at"),
		replaces: text("replaces"),
		replacedBy: text("replaced_by"),
		contradicts: text("contradicts"),
		sessionId: text("session_id"),
		/** The row's number in its session. */
		number: integer("number"),
		/** False: the conversation is not kept ("Only facts"). */
		stored: integer("stored", { mode: "boolean" }),
		deviceId: text("device_id"),
		chatId: text("chat_id"),
		messageId: text("message_id"),
		/** Its row in `assistant_memory`, when it is mirrored there. */
		noteId: text("note_id"),
		createdAt: integer("created_at").notNull(),
		updatedAt: integer("updated_at").notNull(),
		/**
		 * The group of facts of a project that say the same, by the id of the one that leads it; null: its own id. The leading
		 * fact may be gone, and the group stays.
		 */
		sameAs: text("same_as"),
		/** False: only true for a while, so it fades. Null: not judged, so it does not. */
		lasting: integer("lasting", { mode: "boolean" }),
		/** Since when the owner keeps it for good. */
		keptAt: integer("kept_at"),
		/** The sorting-in run that last judged it. */
		sortRun: text("sort_run"),
		/** True: its text or quote reads like a permission. Null: from before this was noted. */
		held: integer("held", { mode: "boolean" }),
	},
	(table) => [
		index("memory_fact_same_idx").on(table.sameAs),
		index("memory_fact_project_hash_idx").on(table.projectId, table.hash),
		index("memory_fact_happened_idx").on(table.happenedAt, table.id),
		index("memory_fact_session_idx").on(table.sessionId),
		index("memory_fact_device_idx").on(table.deviceId),
		index("memory_fact_chat_idx").on(table.chatId),
		uniqueIndex("memory_fact_note_unique").on(table.noteId),
	],
);

/** Two facts the owner said are not the same: never joined again. */
export const memoryFactApart = sqliteTable(
	"memory_fact_apart",
	{
		a: text("a")
			.notNull()
			.references(() => memoryFact.id, { onDelete: "cascade" }),
		b: text("b")
			.notNull()
			.references(() => memoryFact.id, { onDelete: "cascade" }),
	},
	(table) => [
		primaryKey({ columns: [table.a, table.b] }),
		index("memory_fact_apart_b_idx").on(table.b),
	],
);

/** One run that sorts in the facts from before topics: what it may cost, what it cost, what is with Anthropic. */
export const memorySortRun = sqliteTable("memory_sort_run", {
	id: text("id").primaryKey(),
	state: text("state")
		.$type<
			| "running"
			| "stopping"
			| "stopped"
			| "done"
			| "failed"
			| "undoing"
			// taken back, and kept only until its batch is deleted at Anthropic
			| "undone"
		>()
		.notNull(),
	model: text("model").notNull(),
	capMicros: integer("cap_micros").notNull(),
	costMicros: integer("cost_micros").notNull().default(0),
	/** The facts there were to sort when it was started. */
	total: integer("total").notNull(),
	/** Of those through: judged, left on this server, and sent without an answer that could be used. */
	sorted: integer("sorted").notNull().default(0),
	stayed: integer("stayed").notNull().default(0),
	unanswered: integer("unanswered").notNull().default(0),
	/** Counted up with every change; noted outside the database too, so that an older database is told. */
	seq: integer("seq").notNull().default(0),
	/** The requests that are with Anthropic, by the ids of their facts alone. */
	batch: text("batch", { mode: "json" }).$type<SortBatch>(),
	/** Why it ended without being through, as a code. */
	reason: text("reason"),
	createdAt: integer("created_at").notNull(),
	finishedAt: integer("finished_at"),
});

export interface SortBatch {
	/** Null: sent, and no id came back. */
	id: string | null;
	/** The most it can cost. */
	worstMicros: number;
	/** When it was sent. */
	at?: number;
	/** The requests whose answers were taken, and what they cost. */
	taken?: string[];
	takenMicros?: number;
	/** Its answer is not wanted: it is only to be deleted at Anthropic. */
	drop?: boolean;
	requests: { id: string; project: string; facts: string[]; known: string[] }[];
}

/** What a run changed of a fact, to take it back by. */
export const memorySortChange = sqliteTable(
	"memory_sort_change",
	{
		seq: integer("seq").primaryKey({ autoIncrement: true }),
		runId: text("run_id")
			.notNull()
			.references(() => memorySortRun.id, { onDelete: "cascade" }),
		factId: text("fact_id").notNull(),
		field: text("field").notNull(),
		was: text("was"),
		now: text("now"),
	},
	(table) => [index("memory_sort_change_run_idx").on(table.runId)],
);

/** A general subject that facts of any project are about. The name is sealed. */
export const memoryTopic = sqliteTable(
	"memory_topic",
	{
		id: text("id").primaryKey(),
		sealed: blob("sealed", { mode: "buffer" }).notNull(),
		/** An HMAC of what the name is known again by. */
		hash: text("hash").notNull(),
		/** Whose facts first gave the name: a computer that may see it may be told the name. */
		fromProject: text("from_project"),
		/** Set: the private topic of a project kept to itself. */
		ownProject: text("own_project").references(() => memoryProject.id, {
			onDelete: "cascade",
		}),
		ownerNamed: integer("owner_named", { mode: "boolean" })
			.notNull()
			.default(false),
		mergedInto: text("merged_into"),
		hiddenAt: integer("hidden_at"),
		createdAt: integer("created_at").notNull(),
	},
	(table) => [index("memory_topic_hash_idx").on(table.hash)],
);

export const memoryFactTopic = sqliteTable(
	"memory_fact_topic",
	{
		factId: text("fact_id")
			.notNull()
			.references(() => memoryFact.id, { onDelete: "cascade" }),
		topicId: text("topic_id")
			.notNull()
			.references(() => memoryTopic.id, { onDelete: "cascade" }),
		by: text("by").$type<"neod" | "owner">().notNull(),
		/** The owner took it away: never added again. */
		off: integer("off", { mode: "boolean" }).notNull().default(false),
		sortRun: text("sort_run"),
	},
	(table) => [
		primaryKey({ columns: [table.factId, table.topicId] }),
		index("memory_fact_topic_topic_idx").on(table.topicId),
	],
);

/** How far a stored session was drawn, and when it is tried again. */
export const memoryDraw = sqliteTable("memory_draw", {
	sessionId: text("session_id")
		.primaryKey()
		.references(() => memorySession.id, { onDelete: "cascade" }),
	/** The last row number drawn. */
	upto: integer("upto").notNull().default(0),
	/** False: no person typed in it. */
	interactive: integer("interactive", { mode: "boolean" })
		.notNull()
		.default(true),
	attempts: integer("attempts").notNull().default(0),
	nextAt: integer("next_at"),
});

/** A session of an "Only facts" folder whose rows wait in a sealed file for their facts; `rows` 0: drawn or dropped. */
export const memoryPending = sqliteTable(
	"memory_pending",
	{
		id: text("id").primaryKey(),
		projectId: text("project_id")
			.notNull()
			.references(() => memoryProject.id, { onDelete: "cascade" }),
		deviceId: text("device_id").notNull(),
		externalId: text("external_id").notNull(),
		interactive: integer("interactive", { mode: "boolean" })
			.notNull()
			.default(true),
		rows: integer("rows").notNull().default(0),
		bytes: integer("bytes").notNull().default(0),
		firstAt: integer("first_at").notNull(),
		lastAt: integer("last_at").notNull(),
		attempts: integer("attempts").notNull().default(0),
		nextAt: integer("next_at"),
	},
	(table) => [
		uniqueIndex("memory_pending_project_external_device_unique").on(
			table.projectId,
			table.externalId,
			table.deviceId,
		),
	],
);

/** The ids of rows already taken from a waiting session. */
export const memoryPendingSeen = sqliteTable(
	"memory_pending_seen",
	{
		pendingId: text("pending_id")
			.notNull()
			.references(() => memoryPending.id, { onDelete: "cascade" }),
		uuid: text("uuid").notNull(),
	},
	(table) => [primaryKey({ columns: [table.pendingId, table.uuid] })],
);

/** How far an Assistant chat was drawn. */
export const memoryChatDraw = sqliteTable("memory_chat_draw", {
	chatId: text("chat_id")
		.primaryKey()
		.references(() => assistantChat.id, { onDelete: "cascade" }),
	/** The time of its last drawn message. */
	uptoAt: integer("upto_at").notNull().default(0),
	attempts: integer("attempts").notNull().default(0),
	nextAt: integer("next_at"),
});

// Memory: timeline and usage (0152). Subjects, branches, titles and notes are only in the `sealed` columns.

const memoryProjectRef = () =>
	text("project_id").references(() => memoryProject.id, {
		onDelete: "cascade",
	});

/** One request's tokens. */
export const memoryUsage = sqliteTable(
	"memory_usage",
	{
		deviceId: text("device_id").notNull(),
		/** Claude Code's session id. */
		session: text("session").notNull(),
		key: text("key").notNull(),
		projectId: memoryProjectRef().notNull(),
		at: integer("at").notNull(),
		model: text("model").notNull(),
		agent: integer("agent", { mode: "boolean" }).notNull(),
		input: integer("input").notNull(),
		output: integer("output").notNull(),
		cacheRead: integer("cache_read").notNull(),
		cacheWrite: integer("cache_write").notNull(),
		/** What this request added to the estimated cost; null where no price is known. */
		cost: real("cost"),
		receivedAt: integer("received_at").notNull().default(0),
	},
	(table) => [
		primaryKey({ columns: [table.deviceId, table.session, table.key] }),
		index("memory_usage_at_idx").on(table.at),
		index("memory_usage_project_idx").on(table.projectId),
	],
);

/** One reading of a limit; `account` "": not known. */
export const memoryLimit = sqliteTable(
	"memory_limit",
	{
		deviceId: text("device_id").notNull(),
		window: text("window").notNull(),
		at: integer("at").notNull(),
		account: text("account").notNull().default(""),
		percent: real("percent").notNull(),
		resetsAt: integer("resets_at"),
	},
	(table) => [
		primaryKey({ columns: [table.deviceId, table.window, table.at] }),
		index("memory_limit_at_idx").on(table.at),
	],
);

/**
 * A commit is known by its author time, its author and its place among that author's commits of that second: a rebase or an
 * amend keeps all three and gives it another id.
 */
export const memoryCommit = sqliteTable(
	"memory_commit",
	{
		projectId: memoryProjectRef().notNull(),
		/** The id it was last seen with. */
		sha: text("sha").notNull(),
		/** A hash of the author's address. */
		author: text("author").notNull(),
		deviceId: text("device_id").notNull(),
		session: text("session"),
		/** The author time. */
		at: integer("at").notNull(),
		/** Counted from 0. */
		nth: integer("nth").notNull(),
		added: integer("added").notNull(),
		removed: integer("removed").notNull(),
		files: integer("files").notNull(),
		/** The subject and the branch. */
		sealed: blob("sealed", { mode: "buffer" }),
		byClaude: integer("by_claude", { mode: "boolean" }).notNull(),
		receivedAt: integer("received_at").notNull().default(0),
	},
	(table) => [
		primaryKey({
			columns: [table.projectId, table.at, table.author, table.nth],
		}),
		index("memory_commit_at_idx").on(table.at),
	],
);

/** Reports a computer's queue was too full to keep, one row per delivery that said so. */
export const memoryActivityLoss = sqliteTable(
	"memory_activity_loss",
	{
		deviceId: text("device_id").notNull(),
		at: integer("at").notNull(),
		count: integer("count").notNull(),
	},
	(table) => [primaryKey({ columns: [table.deviceId, table.at] })],
);

export const memoryPr = sqliteTable(
	"memory_pr",
	{
		projectId: memoryProjectRef().notNull(),
		number: integer("number").notNull(),
		url: text("url"),
		sealedTitle: blob("sealed_title", { mode: "buffer" }),
		/** From GitHub, as are the times. */
		state: text("state"),
		openedAt: integer("opened_at"),
		mergedAt: integer("merged_at"),
		closedAt: integer("closed_at"),
		fetchedAt: integer("fetched_at"),
	},
	(table) => [primaryKey({ columns: [table.projectId, table.number] })],
);

/** What a computer did to a pull request. */
export const memoryPrSeen = sqliteTable(
	"memory_pr_seen",
	{
		projectId: memoryProjectRef().notNull(),
		number: integer("number").notNull(),
		action: text("action").notNull(),
		at: integer("at").notNull(),
		deviceId: text("device_id").notNull(),
		session: text("session"),
		receivedAt: integer("received_at").notNull().default(0),
	},
	(table) => [
		primaryKey({
			columns: [table.projectId, table.number, table.action, table.at],
		}),
		index("memory_pr_seen_at_idx").on(table.at),
	],
);

export const memoryGithubRepo = sqliteTable("memory_github_repo", {
	projectId: memoryProjectRef().primaryKey(),
	etag: text("etag"),
	/** The last answer with the list, or that it is unchanged. */
	checkedAt: integer("checked_at"),
	problem: text("problem"),
	/** Whose token gave that answer: `key` or `stack:<id>`. */
	via: text("via"),
	/** What was opened before this is not brought back: the project's data was deleted then. */
	floor: integer("floor"),
	/** The last time asking was tried. */
	triedAt: integer("tried_at"),
});

/** Token sums of folders answered No. Nothing here says which folder. */
export const memoryCount = sqliteTable(
	"memory_count",
	{
		deviceId: text("device_id").notNull(),
		hour: integer("hour").notNull(),
		model: text("model").notNull(),
		input: integer("input").notNull(),
		output: integer("output").notNull(),
		cacheRead: integer("cache_read").notNull(),
		cacheWrite: integer("cache_write").notNull(),
	},
	(table) => [
		primaryKey({ columns: [table.deviceId, table.hour, table.model] }),
		index("memory_count_hour_idx").on(table.hour),
	],
);

export const memoryCountBatch = sqliteTable(
	"memory_count_batch",
	{
		deviceId: text("device_id").notNull(),
		batch: text("batch").notNull(),
		day: integer("day").notNull(),
	},
	(table) => [primaryKey({ columns: [table.deviceId, table.batch] })],
);

/** A note of the owner's on the timeline. */
export const memoryNote = sqliteTable(
	"memory_note",
	{
		id: text("id").primaryKey(),
		projectId: memoryProjectRef(),
		at: integer("at").notNull(),
		sealed: blob("sealed", { mode: "buffer" }).notNull(),
		createdAt: integer("created_at").notNull(),
	},
	(table) => [index("memory_note_at_idx").on(table.at)],
);

/** Who wrote a file of "Agent files" last, and with what content (0153). */
export const memoryAgentFile = sqliteTable("memory_agent_file", {
	name: text("name").primaryKey(),
	by: text("by").$type<"assistant" | "computer" | "owner">().notNull(),
	deviceId: text("device_id"),
	projectId: text("project_id"),
	session: text("session"),
	at: integer("at").notNull(),
	size: integer("size").notNull(),
	sha256: text("sha256").notNull(),
	/** When the owner last read it in Memory. */
	lookedAt: integer("looked_at"),
});

/** What a file of "Agent files" held before it was written over (0153). */
export const memoryAgentVersion = sqliteTable(
	"memory_agent_version",
	{
		/** Its name in the folder's `.versions`. */
		id: text("id").primaryKey(),
		name: text("name").notNull(),
		/** Null: it was put there outside Memory. */
		by: text("by").$type<"assistant" | "computer" | "owner">(),
		deviceId: text("device_id"),
		projectId: text("project_id"),
		session: text("session"),
		/** When it was written. */
		at: integer("at").notNull(),
		size: integer("size").notNull(),
		sha256: text("sha256").notNull(),
		replacedAt: integer("replaced_at").notNull(),
	},
	(table) => [index("memory_agent_version_name_idx").on(table.name)],
);

/** Which computers may use "Agent files". */
export const memoryAgentRight = sqliteTable("memory_agent_right", {
	deviceId: text("device_id")
		.primaryKey()
		.references(() => memoryDevice.id, { onDelete: "cascade" }),
	allowed: integer("allowed", { mode: "boolean" }).notNull(),
});

/**
 * A running note (0154): written by a model about one session. `sealed` holds its title, text and files, sealed with the
 * project's note key. `noteId`: the id its maker gave it, taken once per computer.
 */
export const memoryRunningNote = sqliteTable(
	"memory_running_note",
	{
		id: text("id").primaryKey(),
		projectId: text("project_id")
			.notNull()
			.references(() => memoryProject.id, { onDelete: "cascade" }),
		sessionId: text("session_id")
			.notNull()
			.references(() => memorySession.id, { onDelete: "cascade" }),
		/** The computer whose session it is. */
		deviceId: text("device_id").notNull(),
		madeBy: text("made_by").$type<"computer" | "neod">().notNull(),
		noteId: text("note_id").notNull(),
		/** The subagent whose run it is of; null: the main conversation. One note for each. */
		agent: text("agent"),
		/** `MemoryNoteKind`. */
		kind: text("kind").notNull(),
		sealed: blob("sealed", { mode: "buffer" }).notNull(),
		firstNumber: integer("first_number"),
		lastNumber: integer("last_number"),
		at: integer("at").notNull(),
		createdAt: integer("created_at").notNull(),
		/** Whether it holds a sentence in the developer's own words; the words themselves stand in `sealed` (0162). */
		quoted: integer("quoted", { mode: "boolean" }).notNull().default(false),
	},
	(table) => [
		uniqueIndex("memory_running_note_device_note_unique").on(
			table.deviceId,
			table.noteId,
		),
		uniqueIndex("memory_running_note_session_agent_unique").on(
			table.sessionId,
			table.agent,
		),
		index("memory_running_note_project_idx").on(table.projectId, table.at),
	],
);

/** A running note that took the place of an earlier one (0161). While no newer one is there, the earlier holds again. */
export const memoryNoteReplaced = sqliteTable(
	"memory_note_replaced",
	{
		noteId: text("note_id")
			.notNull()
			.references(() => memoryRunningNote.id, { onDelete: "cascade" }),
		byId: text("by_id")
			.notNull()
			.references(() => memoryRunningNote.id, { onDelete: "cascade" }),
	},
	(table) => [
		primaryKey({ columns: [table.noteId, table.byId] }),
		index("memory_note_replaced_by_idx").on(table.byId),
	],
);

/** The last number given to a note or summary of a project (0162). It only goes up: a number names one thing for good. */
export const memoryNoteCounter = sqliteTable("memory_note_counter", {
	projectId: text("project_id")
		.primaryKey()
		.references(() => memoryProject.id, { onDelete: "cascade" }),
	last: integer("last").notNull(),
});

/** The number of one note or summary of a project (0162). A trigger takes it with what it names. */
export const memoryNoteNumber = sqliteTable(
	"memory_note_number",
	{
		projectId: text("project_id")
			.notNull()
			.references(() => memoryProject.id, { onDelete: "cascade" }),
		itemId: text("item_id").notNull(),
		number: integer("number").notNull(),
	},
	(table) => [
		primaryKey({ columns: [table.projectId, table.number] }),
		uniqueIndex("memory_note_number_item_idx").on(
			table.itemId,
			table.projectId,
		),
	],
);

/** The summary of one session (0154), replaced when the session goes on; `sealed`: asked, done, learned, next. */
export const memoryRunningSummary = sqliteTable(
	"memory_running_summary",
	{
		id: text("id").primaryKey(),
		projectId: text("project_id")
			.notNull()
			.references(() => memoryProject.id, { onDelete: "cascade" }),
		sessionId: text("session_id")
			.notNull()
			.references(() => memorySession.id, { onDelete: "cascade" }),
		deviceId: text("device_id").notNull(),
		madeBy: text("made_by").$type<"computer" | "neod">().notNull(),
		noteId: text("note_id").notNull(),
		sealed: blob("sealed", { mode: "buffer" }).notNull(),
		at: integer("at").notNull(),
		updatedAt: integer("updated_at").notNull(),
	},
	(table) => [
		uniqueIndex("memory_running_summary_session_unique").on(table.sessionId),
		index("memory_running_summary_project_idx").on(table.projectId, table.at),
	],
);

/** One call of a computer's model for its running notes: numbers only (migration 0155). */
export const memoryNoteCall = sqliteTable(
	"memory_note_call",
	{
		deviceId: text("device_id")
			.notNull()
			.references(() => memoryDevice.id, { onDelete: "cascade" }),
		id: text("id").notNull(),
		projectId: text("project_id")
			.notNull()
			.references(() => memoryProject.id, { onDelete: "cascade" }),
		at: integer("at").notNull(),
		inputTokens: integer("input_tokens").notNull(),
		outputTokens: integer("output_tokens").notNull(),
		plan: integer("plan", { mode: "boolean" }).notNull(),
	},
	(table) => [
		primaryKey({ columns: [table.deviceId, table.id] }),
		index("memory_note_call_at_idx").on(table.at),
	],
);

/** Why a computer's notes are paused or stopped, and since when (migration 0155). */
export const memoryNotePause = sqliteTable(
	"memory_note_pause",
	{
		deviceId: text("device_id")
			.notNull()
			.references(() => memoryDevice.id, { onDelete: "cascade" }),
		id: text("id").notNull(),
		/** Null: of the whole computer. */
		projectId: text("project_id").references(() => memoryProject.id, {
			onDelete: "cascade",
		}),
		why: text("why").$type<MemoryNoteWhy>().notNull(),
		since: integer("since").notNull(),
		/** Null: until a later call is answered. */
		until: integer("until"),
	},
	(table) => [
		primaryKey({ columns: [table.deviceId, table.id] }),
		index("memory_note_pause_since_idx").on(table.since),
	],
);

/**
 * Notes and summaries imported from claude-mem (0157): most have no conversation here. `sealed` as in the running notes;
 * `importKey` is what one is known again by, from any computer; `externalSession` is "" where claude-mem did not know it.
 */
export const memoryImported = sqliteTable(
	"memory_imported",
	{
		id: text("id").primaryKey(),
		projectId: text("project_id")
			.notNull()
			.references(() => memoryProject.id, { onDelete: "cascade" }),
		/** The computer it came from. */
		deviceId: text("device_id").notNull(),
		externalSession: text("external_session").notNull(),
		importKey: text("import_key").notNull(),
		type: text("type").$type<"note" | "summary">().notNull(),
		/** `MemoryNoteKind`; null for a summary. */
		kind: text("kind"),
		sealed: blob("sealed", { mode: "buffer" }).notNull(),
		at: integer("at").notNull(),
		createdAt: integer("created_at").notNull(),
	},
	(table) => [
		uniqueIndex("memory_imported_key_unique").on(table.importKey),
		index("memory_imported_project_idx").on(table.projectId, table.at),
		index("memory_imported_session_idx").on(
			table.deviceId,
			table.externalSession,
		),
	],
);

/** The imported notes a model has read for facts (0158), so that none is read twice. */
export const memoryImportedDraw = sqliteTable("memory_imported_draw", {
	importedId: text("imported_id")
		.primaryKey()
		.references(() => memoryImported.id, { onDelete: "cascade" }),
	drawnAt: integer("drawn_at").notNull(),
});

/**
 * The imported note a fact was drawn from (0158): the fact goes when the note does. No reference to the note, so that the
 * row is still there to say which fact that is.
 */
export const memoryImportedFact = sqliteTable(
	"memory_imported_fact",
	{
		factId: text("fact_id")
			.primaryKey()
			.references(() => memoryFact.id, { onDelete: "cascade" }),
		importedId: text("imported_id").notNull(),
	},
	(table) => [index("memory_imported_fact_imported_idx").on(table.importedId)],
);

/** The public half of a key that signs the pass of an app (`app-login/keys.ts`); the private half is in the secret store. */
export const appPassKey = sqliteTable("app_pass_key", {
	/** The `kid`: the thumbprint of the public key. */
	id: text("id").primaryKey(),
	publicJwk: text("public_jwk").notNull(),
	createdAt: integer("created_at").notNull(),
	signsFrom: integer("signs_from").notNull(),
	/** Null while nothing replaces it. */
	retiredAt: integer("retired_at"),
});

/**
 * What neod keeps about a public name behind Cloudflare Access; the row goes with the name. `confirmedTarget`: the machine
 * and port the owner confirmed nothing else reaches. `passAudience`: the id this name's passes are made for. `accessAud` is
 * the audience of the Access application `accessAppId` and counts only while the name still has that application.
 */
export const appPublic = sqliteTable("app_public", {
	hostnameId: text("hostname_id")
		.primaryKey()
		.references(() => publicHostname.id, { onDelete: "cascade" }),
	tellApp: integer("tell_app", { mode: "boolean" }).notNull().default(false),
	confirmedTarget: text("confirmed_target"),
	passAudience: text("pass_audience"),
	accessAppId: text("access_app_id"),
	accessAud: text("access_aud"),
});

// Drive health and disk use (migration 0100, kind "neod"). `box` is "local" or a box id, `day` a local day `YYYY-MM-DD`, `drive`
// a `DriveKey`. Two parts of neod write `disk_drive` and `disk_drive_day`: the counting and the drive health. An upsert sets only
// the columns of its writer.

/** Bytes per app and day; `appKind` is a `DiskAppKind`, `app` and `part` are "" where a row has none. */
export const diskAppDay = sqliteTable(
	"disk_app_day",
	{
		box: text("box").notNull(),
		day: text("day").notNull(),
		appKind: text("app_kind").notNull(),
		app: text("app").notNull(),
		part: text("part").notNull(),
		readBytes: integer("read_bytes").notNull(),
		writeBytes: integer("write_bytes").notNull(),
	},
	(table) => [
		primaryKey({
			columns: [table.box, table.day, table.appKind, table.app, table.part],
		}),
	],
);

/** Bytes per program of this box and day; signed, a cancelled write takes an earlier one back. */
export const diskProgramDay = sqliteTable(
	"disk_program_day",
	{
		day: text("day").notNull(),
		appKind: text("app_kind").notNull(),
		app: text("app").notNull(),
		part: text("part").notNull(),
		program: text("program").notNull(),
		readBytes: integer("read_bytes").notNull(),
		writeBytes: integer("write_bytes").notNull(),
	},
	(table) => [
		primaryKey({
			columns: [table.day, table.appKind, table.app, table.part, table.program],
		}),
	],
);

/** A drive's day. The counting writes the bytes and `coveredMs` (0: not counted), the health `badSectors` and `crcErrors`. */
export const diskDriveDay = sqliteTable(
	"disk_drive_day",
	{
		box: text("box").notNull(),
		drive: text("drive").notNull(),
		day: text("day").notNull(),
		readBytes: integer("read_bytes").notNull().default(0),
		writeBytes: integer("write_bytes").notNull().default(0),
		coveredMs: integer("covered_ms").notNull().default(0),
		badSectors: integer("bad_sectors"),
		crcErrors: integer("crc_errors"),
	},
	(table) => [primaryKey({ columns: [table.box, table.drive, table.day] })],
);

/**
 * What neod knows of a drive. The counting writes `ownBytes` and `countedSince`; the drive health `title` to `readAt`,
 * `unitBytes` to `shortLife`. Both write `driveId` and `seenAt`.
 */
export const diskDrive = sqliteTable(
	"disk_drive",
	{
		box: text("box").notNull(),
		drive: text("drive").notNull(),
		driveId: text("drive_id").notNull(),
		title: text("title").notNull().default(""),
		bus: text("bus").notNull().default("other"),
		size: integer("size").notNull().default(0),
		/** `DriveSummary`, parsed again by whoever reads it. */
		summary: text("summary", { mode: "json" }).$type<unknown>(),
		/** The drive health's last readings, parsed again by whoever reads them. */
		reading: text("reading", { mode: "json" }).$type<unknown>(),
		readAt: integer("read_at"),
		ownBytes: integer("own_bytes").notNull().default(0),
		countedSince: integer("counted_since"),
		/** The unit of the drive's raw "total written", once found, and the point it is measured from. */
		unitBytes: integer("unit_bytes"),
		anchorRaw: integer("anchor_raw"),
		anchorOwn: integer("anchor_own"),
		ratingTb: real("rating_tb"),
		/** The warning "lasts less than a year" is raised (it has a band to clear). */
		shortLife: integer("short_life", { mode: "boolean" })
			.notNull()
			.default(false),
		seenAt: integer("seen_at").notNull(),
	},
	(table) => [primaryKey({ columns: [table.box, table.drive] })],
);

/** The last raw counters of a box, stored in the transaction of the sums. `wallMs` is also the box's last good answer. */
export const diskCountState = sqliteTable("disk_count_state", {
	box: text("box").primaryKey(),
	bootId: text("boot_id").notNull(),
	uptimeMs: integer("uptime_ms").notNull(),
	wallMs: integer("wall_ms").notNull(),
	/** The counting's own state, parsed again when it is loaded. */
	state: text("state", { mode: "json" }).notNull().$type<unknown>(),
});

// Memory: pages (0156). A paragraph's text is only in the `sealed` columns; a page's title is its note's.
export const memoryPage = sqliteTable(
	"memory_page",
	{
		id: text("id").primaryKey(),
		noteId: text("note_id").notNull(),
		kind: text("kind").$type<MemoryPageKind>().notNull(),
		/** Set: the page of that project. No reference: the removal needs the row to move or delete its note. */
		projectId: text("project_id"),
		/** The project whose run made a topic page. */
		madeBy: text("made_by"),
		/** The hash of the title neod gave the note: a title that no longer has it is the owner's. */
		titleHash: text("title_hash"),
		rev: integer("rev").notNull().default(0),
		createdAt: integer("created_at").notNull(),
		goneAt: integer("gone_at"),
	},
	(table) => [
		uniqueIndex("memory_page_note_unique").on(table.noteId),
		uniqueIndex("memory_page_project_unique")
			.on(table.projectId)
			.where(sql`kind = 'project'`),
	],
);

const paragraphRef = () =>
	text("paragraph_id")
		.notNull()
		.references(() => memoryParagraph.id, { onDelete: "cascade" });
const pageRef = () =>
	text("page_id")
		.notNull()
		.references(() => memoryPage.id, { onDelete: "cascade" });
const ofProject = () =>
	text("project_id")
		.notNull()
		.references(() => memoryProject.id, { onDelete: "cascade" });

export const memoryParagraph = sqliteTable(
	"memory_paragraph",
	{
		id: text("id").primaryKey(),
		pageId: pageRef(),
		projectId: ofProject(),
		sealed: blob("sealed", { mode: "buffer" }).notNull(),
		level: text("level").$type<MemoryFactLevel>().notNull(),
		writtenBy: text("written_by")
			.$type<MemoryPageWriter>()
			.notNull()
			.default("run"),
		version: integer("version").notNull().default(1),
		runId: text("run_id"),
		createdAt: integer("created_at").notNull(),
		changedAt: integer("changed_at").notNull(),
		/** When its reference was first seen in the page's note. */
		insertedAt: integer("inserted_at"),
		/** A run took it out: kept, with its versions, and not read. */
		droppedAt: integer("dropped_at"),
		/** When the facts of a dropped one were offered to a run again. */
		againAt: integer("again_at"),
		/** How often the facts of a hidden one were offered and not written, and a hash of those facts. */
		missed: integer("missed").notNull().default(0),
		missedMark: text("missed_mark"),
	},
	(table) => [
		index("memory_paragraph_page_idx").on(table.pageId),
		index("memory_paragraph_project_idx").on(table.projectId),
	],
);

/** Which project a paragraph came from, also once it is gone: a block the owner took over still names it. */
export const memoryParagraphOrigin = sqliteTable(
	"memory_paragraph_origin",
	{
		paragraphId: text("paragraph_id").primaryKey(),
		projectId: text("project_id")
			.notNull()
			.references(() => memoryProject.id, { onDelete: "cascade" }),
	},
	(table) => [index("memory_paragraph_origin_project_idx").on(table.projectId)],
);

/**
 * A paragraph the owner took off a page or took over, with each fact it rested on. Kept when the paragraph is gone, so
 * that those facts are not written on that page again while they say the same (`mark`, a hash of the fact's words), and
 * never while the owner's own paragraph made from it stands there (`standing`).
 */
export const memoryParagraphOff = sqliteTable(
	"memory_paragraph_off",
	{
		pageId: pageRef(),
		/** No reference: the row may go. */
		paragraphId: text("paragraph_id").notNull(),
		factId: text("fact_id").notNull(),
		projectId: ofProject(),
		mark: text("mark").notNull(),
		standing: integer("standing", { mode: "boolean" }).notNull().default(false),
		at: integer("at").notNull(),
	},
	(table) => [
		primaryKey({
			columns: [table.pageId, table.paragraphId, table.factId],
		}),
		index("memory_paragraph_off_project_idx").on(table.projectId),
	],
);

export const memoryParagraphVersion = sqliteTable(
	"memory_paragraph_version",
	{
		paragraphId: paragraphRef(),
		n: integer("n").notNull(),
		sealed: blob("sealed", { mode: "buffer" }).notNull(),
		level: text("level").$type<MemoryFactLevel>().notNull(),
		writtenBy: text("written_by")
			.$type<MemoryPageWriter>()
			.notNull()
			.default("run"),
		runId: text("run_id"),
		at: integer("at").notNull(),
	},
	(table) => [primaryKey({ columns: [table.paragraphId, table.n] })],
);

export const memoryParagraphFact = sqliteTable(
	"memory_paragraph_fact",
	{
		paragraphId: paragraphRef(),
		version: integer("version").notNull(),
		n: integer("n").notNull(),
		/** No reference: a missing fact hides the paragraph. */
		factId: text("fact_id").notNull(),
	},
	(table) => [
		primaryKey({ columns: [table.paragraphId, table.version, table.n] }),
		index("memory_paragraph_fact_fact_idx").on(table.factId),
	],
);

export const memoryRun = sqliteTable("memory_run", {
	id: text("id").primaryKey(),
	state: text("state").$type<MemoryRunState>().notNull(),
	startedAt: integer("started_at").notNull(),
	endedAt: integer("ended_at"),
	pages: integer("pages").notNull().default(0),
	paragraphs: integer("paragraphs").notNull().default(0),
	costMicros: integer("cost_micros").notNull().default(0),
	reason: text("reason").$type<MemoryRunReason>(),
	batchId: text("batch_id"),
	batchRemovedAt: integer("batch_removed_at"),
});

export const memoryRunRequest = sqliteTable(
	"memory_run_request",
	{
		customId: text("custom_id").primaryKey(),
		runId: text("run_id")
			.notNull()
			.references(() => memoryRun.id, { onDelete: "cascade" }),
		kind: text("kind").$type<"write" | "check">().notNull(),
		/** Null: the project was deleted while the request was out. */
		projectId: text("project_id").references(() => memoryProject.id, {
			onDelete: "set null",
		}),
		pageId: text("page_id"),
		model: text("model").notNull(),
		worstMicros: integer("worst_micros").notNull(),
		cursorAt: integer("cursor_at"),
		cursorFact: text("cursor_fact"),
		appliedAt: integer("applied_at"),
	},
	(table) => [
		index("memory_run_request_run_idx").on(table.runId),
		index("memory_run_request_project_idx").on(table.projectId),
	],
);

export const memoryRunSource = sqliteTable(
	"memory_run_source",
	{
		customId: text("custom_id")
			.notNull()
			.references(() => memoryRunRequest.customId, { onDelete: "cascade" }),
		kind: text("kind")
			.$type<"fact" | "paragraph" | "page" | "forget" | "again" | "mine">()
			.notNull(),
		n: integer("n").notNull(),
		ref: text("ref").notNull(),
		/** A paragraph's, when it was sent. */
		version: integer("version"),
		/** Of a `forget`: a hash of the facts offered with it. */
		mark: text("mark"),
	},
	(table) => [primaryKey({ columns: [table.customId, table.kind, table.n] })],
);

export const memoryPageCursor = sqliteTable("memory_page_cursor", {
	projectId: text("project_id")
		.primaryKey()
		.references(() => memoryProject.id, { onDelete: "cascade" }),
	at: integer("at").notNull(),
	factId: text("fact_id").notNull(),
});

export const memoryFlag = sqliteTable(
	"memory_flag",
	{
		id: text("id").primaryKey(),
		pageId: pageRef(),
		projectId: ofProject(),
		textHash: text("text_hash").notNull(),
		factId: text("fact_id").notNull(),
		foundAt: integer("found_at").notNull(),
		rightAt: integer("right_at"),
	},
	(table) => [
		uniqueIndex("memory_flag_unique").on(
			table.pageId,
			table.textHash,
			table.factId,
		),
	],
);

export const memoryCheckItem = sqliteTable(
	"memory_check_item",
	{
		id: text("id").primaryKey(),
		kind: text("kind").notNull(),
		ref: text("ref").notNull(),
		ref2: text("ref2").notNull().default(""),
		foundAt: integer("found_at").notNull(),
		dismissedAt: integer("dismissed_at"),
	},
	(table) => [
		uniqueIndex("memory_check_item_unique").on(
			table.kind,
			table.ref,
			table.ref2,
		),
	],
);

export const memoryMapPlace = sqliteTable(
	"memory_map_place",
	{
		kind: text("kind").$type<MapKind>().notNull(),
		ref: text("ref").notNull(),
		projectId: memoryProjectRef(),
		x: real("x").notNull(),
		y: real("y").notNull(),
	},
	(table) => [primaryKey({ columns: [table.kind, table.ref] })],
);

/** Which page names what (0144). Made from the content of the pages (`notes/mentions.ts`), so it can be made again. */
export const noteMention = sqliteTable(
	"note_mention",
	{
		noteId: text("note_id")
			.notNull()
			.references(() => note.id, { onDelete: "cascade" }),
		kind: text("kind").notNull(),
		ref: text("ref").notNull(),
		snippet: text("snippet").notNull(),
	},
	(table) => [
		primaryKey({ columns: [table.noteId, table.kind, table.ref] }),
		index("note_mention_ref_idx").on(table.kind, table.ref),
	],
);

export const noteMentionPage = sqliteTable("note_mention_page", {
	noteId: text("note_id")
		.primaryKey()
		.references(() => note.id, { onDelete: "cascade" }),
	seq: integer("seq").notNull(),
});

/** The rows of the scheduler (schedule/store.ts): one per kind and key, claimed before its thing is done. */
export const scheduleItem = sqliteTable(
	"schedule_item",
	{
		kind: text("kind").notNull(),
		key: text("key").notNull(),
		at: integer("at").notNull(),
		/** JSON, ids only. */
		payload: text("payload").notNull(),
		claimedAt: integer("claimed_at"),
		result: text("result"),
	},
	(table) => [
		primaryKey({ columns: [table.kind, table.key] }),
		index("schedule_item_open_idx").on(table.at).where(sql`claimed_at IS NULL`),
	],
);

// The sign-in for apps from outside (migration 0131, feature `app-login.provider`). Storage kind: neod, part of the encrypted
// self backup.

/** An app the owner registered by hand. Its secret is in the secret store. */
export const oidcClient = sqliteTable("oidc_client", {
	id: text("id").primaryKey(),
	name: text("name").notNull(),
	redirectUris: text("redirect_uris", { mode: "json" })
		.notNull()
		.$type<unknown>(),
	createdAt: integer("created_at").notNull(),
});

/** Which guest may sign in to which app; the owner has no row here and may to every one. */
export const oidcClientAccess = sqliteTable(
	"oidc_client_access",
	{
		clientId: text("client_id")
			.notNull()
			.references(() => oidcClient.id, { onDelete: "cascade" }),
		personId: text("person_id")
			.notNull()
			.references(() => appPerson.id, { onDelete: "cascade" }),
		createdAt: integer("created_at").notNull(),
	},
	(table) => [primaryKey({ columns: [table.clientId, table.personId] })],
);

/** A session, grant, code or token of the provider, under the hash of its id (`app-login/public/records.ts`). */
export const oidcRecord = sqliteTable(
	"oidc_record",
	{
		model: text("model").notNull(),
		idHash: text("id_hash").notNull(),
		payload: text("payload", { mode: "json" })
			.notNull()
			.$type<Record<string, unknown>>(),
		grantId: text("grant_id"),
		uid: text("uid"),
		personId: text("person_id"),
		clientId: text("client_id"),
		expiresAt: integer("expires_at").notNull(),
		consumedAt: integer("consumed_at"),
	},
	(table) => [
		primaryKey({ columns: [table.model, table.idHash] }),
		index("oidc_record_grant_idx").on(table.grantId),
		index("oidc_record_uid_idx").on(table.model, table.uid),
		index("oidc_record_person_idx").on(table.personId),
		index("oidc_record_expires_idx").on(table.expiresAt),
	],
);

/** The public half of a key that signs for apps outside (`app-login/public/keys.ts`); as `appPassKey`, for another use. */
export const oidcKey = sqliteTable("oidc_key", {
	/** The `kid`: the thumbprint of the public key. */
	id: text("id").primaryKey(),
	publicJwk: text("public_jwk").notNull(),
	createdAt: integer("created_at").notNull(),
	signsFrom: integer("signs_from").notNull(),
	/** Null while nothing replaces it. */
	retiredAt: integer("retired_at"),
});

// Data disks (0166): one row for each place a second disk has under /srv/disks (`disk/data-disks/store.ts`).
export const dataDisk = sqliteTable(
	"data_disk",
	{
		slot: text("slot").primaryKey(),
		/** neod's own id of the disk, also in its marker. */
		diskId: text("disk_id").notNull(),
		name: text("name").notNull(),
		/** Null until a set up that erases the drive is through. */
		fsType: text("fs_type"),
		fsUuid: text("fs_uuid"),
		/** neod encrypted it. Nothing of the encryption itself is kept here: no key, no path of one, no id of the volume. */
		encrypted: integer("encrypted", { mode: "boolean" })
			.notNull()
			.default(false),
		/** Encrypted only: there is a copy of its header on this system, and the share that got one last. */
		headerHere: integer("header_here", { mode: "boolean" })
			.notNull()
			.default(false),
		headerShare: text("header_share"),
		/** The drive it was last seen on. */
		driveId: text("drive_id").notNull(),
		removable: integer("removable", { mode: "boolean" }).notNull(),
		/** `erased` (neod made the file system) or `kept` (the files that were there). */
		origin: text("origin").notNull(),
		/** The owner took it out of use: neod does not connect it by itself and does not miss it. */
		ejected: integer("ejected", { mode: "boolean" }).notNull().default(false),
		/** False while it is being set up, and afterwards when that was cut off. */
		finished: integer("finished", { mode: "boolean" }).notNull().default(false),
		createdAt: integer("created_at").notNull(),
		lastMountedAt: integer("last_mounted_at"),
	},
	(table) => [uniqueIndex("data_disk_fs_uuid_idx").on(table.fsUuid)],
);

/** The owner said that the recovery key of the encrypted disk at this place is written down. Never the key. */
export const dataDiskKey = sqliteTable("data_disk_key", {
	slot: text("slot").primaryKey(),
	/** The disk that was meant (`data_disk.disk_id`). */
	diskId: text("disk_id").notNull(),
	confirmedAt: integer("confirmed_at").notNull(),
	confirmedBy: text("confirmed_by").notNull(),
});

// The place of an app's data (0167, `stacks/data/store.ts`).
/** Where new data of an app goes; no row: the system disk. */
export const stackDataPlace = sqliteTable("stack_data_place", {
	stackId: text("stack_id").primaryKey(),
	/** `system`, or the place of a data disk. */
	place: text("place").notNull(),
	/** `data_disk.disk_id` of the disk there when the place was chosen; null on the system disk. */
	disk: text("disk_id"),
});

/** A volume or folder of an app that neod has placed. One without a row is where the compose file puts it. */
export const stackData = sqliteTable(
	"stack_data",
	{
		stackId: text("stack_id").notNull(),
		/** `StackDataId`. */
		item: text("item").notNull(),
		/** `volume` or `folder`. */
		kind: text("kind").notNull(),
		/** The volume's name in the compose file, or the folder's path inside the stack's folder. */
		key: text("key").notNull(),
		place: text("place").notNull(),
		/** `data_disk.disk_id`: another disk may get this place later. Null on the system disk. */
		disk: text("disk_id"),
		/** The Docker volume it is; null: as the compose file has it (it was there before the app got its place). */
		volume: text("volume"),
		/** The folder on the data disk; null on the system disk. */
		path: text("path"),
		at: integer("at").notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.stackId, t.item] }),
		uniqueIndex("stack_data_volume_idx").on(t.volume),
	],
);

/** A copy no app uses any more. Only the owner deletes one. */
export const stackDataOld = sqliteTable("stack_data_old", {
	id: text("id").primaryKey(),
	stackId: text("stack_id").notNull(),
	stackName: text("stack_name").notNull(),
	item: text("item").notNull(),
	kind: text("kind").notNull(),
	key: text("key").notNull(),
	place: text("place").notNull(),
	/** `data_disk.disk_id`; null on the system disk. */
	disk: text("disk_id"),
	/** The Docker volume it is; null for a folder that lies in the stack's folder. */
	volume: text("volume"),
	/** The folder on a data disk, or the one in the stack's folder; null for a volume Docker keeps itself. */
	path: text("path"),
	/** What it takes; null where nobody has counted. */
	bytes: integer("bytes"),
	at: integer("at").notNull(),
	/** `StackDataOld.why`. */
	why: text("why").notNull(),
	/** `StackDataOld.ran`. */
	ran: text("ran"),
	/** Whether it is all of the data; null where that was not written down. */
	whole: integer("whole", { mode: "boolean" }),
});

// Disk images of the library, machines made from them, first starts (0171, `images/records.ts`, `machines/first-start.ts`).
/** What neod's own check found in a disk image. It counts only while the file has the size and time it had then. */
export const diskImage = sqliteTable(
	"disk_image",
	{
		box: text("box").notNull(),
		name: text("name").notNull(),
		/** Null for a compressed one whose name does not say what is in it. */
		format: text("format").$type<ImageFormat>(),
		/** An `.xz`: what is in it is checked when it is used, and its size is unknown. */
		compressed: integer("compressed", { mode: "boolean" })
			.notNull()
			.default(false),
		virtualBytes: integer("virtual_bytes"),
		fileBytes: integer("file_bytes").notNull(),
		sha256: text("sha256"),
		origin: text("origin").$type<ImageOrigin["kind"]>().notNull(),
		/** The ready system's id or the machine's name, never an address (it can carry a token). */
		originRef: text("origin_ref"),
		makerDate: text("maker_date"),
		checkedAt: integer("checked_at").notNull(),
		/** The size and time of the volume as libvirt told them right after. */
		seenBytes: integer("seen_bytes").notNull(),
		seenMtime: integer("seen_mtime"),
	},
	(t) => [primaryKey({ columns: [t.box, t.name] })],
);

/** The image a machine was made from. The machine is a full copy: this says where it comes from and holds nothing back. */
export const machineOrigin = sqliteTable("machine_origin", {
	machineUuid: text("machine_uuid").primaryKey(),
	imageBox: text("image_box").notNull(),
	imagePool: text("image_pool").notNull(),
	imageName: text("image_name").notNull(),
	madeAt: integer("made_at").notNull(),
});

/** The newest list of checksums of a ready system that was used: an older one is not taken again. */
export const readyList = sqliteTable(
	"ready_list",
	{
		system: text("system").notNull(),
		arch: text("arch").notNull(),
		/** When the maker signed it (epoch ms). */
		listAt: integer("list_at").notNull(),
	},
	(t) => [primaryKey({ columns: [t.system, t.arch] })],
);

/** How far the first start of a machine is that neod gave a name, a user or an identity. No key and no password. */
export const machineFirstStart = sqliteTable("machine_first_start", {
	machineUuid: text("machine_uuid").primaryKey(),
	box: text("box").notNull(),
	/** `first`: a new system got its user. `identity`: a copy gets a name, a machine ID and host keys of its own. */
	kind: text("kind").$type<FirstStart["kind"]>().notNull(),
	way: text("way").$type<FirstStart["way"]>().notNull(),
	state: text("state").$type<FirstStart["state"]>().notNull(),
	/** What the machine is a copy of, for the words of the owner's page. */
	source: text("source"),
	/** `first`: the name to sign in with, for the owner's page. The key and the password are not kept. */
	user: text("user"),
	/** The UUID its cloud-init instance id is made from: its own, or that of the machine whose system it goes on with (a restore). */
	instance: text("instance").notNull(),
	createdAt: integer("created_at").notNull(),
	/** `first`: when it was first seen running with the set-up. `identity`: when neod's script was through. */
	givenAt: integer("given_at"),
	doneAt: integer("done_at"),
	reason: text("reason"),
	/** How long the run that is on now was seen running; 0 when none is. Time that neod did not see is not in it. */
	ranMs: integer("ran_ms").notNull().default(0),
	/** How often it was seen starting while its first start was waiting. */
	runs: integer("runs").notNull().default(0),
	/** When neod restarted it for its new machine ID: written down before it is asked for, as it is asked for once only. */
	restartedAt: integer("restarted_at"),
	/** A restore could not put neod's CD into its drive: it is made and put in later. */
	cdMissing: integer("cd_missing", { mode: "boolean" })
		.notNull()
		.default(false),
});

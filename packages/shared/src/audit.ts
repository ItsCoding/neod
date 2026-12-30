// The categories of the audit log (Settings > Logs & audit). An action is a dotted name, at times with words behind it
// (`gateway.route.sign-in login widened`): it belongs to the category that has the longest beginning of that name.

export const AUDIT_CATEGORY_IDS = [
	"signin",
	"security",
	"network",
	"apps",
	"machines",
	"files",
	"backups",
	"terminal",
	"assistant",
	"boxes",
	"memory",
	"system",
	"other",
] as const;
export type AuditCategoryId = (typeof AUDIT_CATEGORY_IDS)[number];

export interface AuditCategory {
	id: Exclude<AuditCategoryId, "other">;
	label: string;
	/** Whole parts of a name: `app` stands for `app` and `app.create`, not for `app-login`. */
	prefixes: readonly string[];
}

export const AUDIT_CATEGORIES: readonly AuditCategory[] = [
	{
		id: "signin",
		label: "Sign-in and sessions",
		prefixes: [
			"login",
			"logout",
			"session",
			"sessions",
			"setup",
			"setup-token",
			"reset-password",
			"password",
			"recovery",
			"profile",
			"confirm",
			"device",
			"power.press",
			// people the owner invited, and neod as the sign-in of apps
			"signin",
			"guest",
			"guests",
		],
	},
	{
		id: "security",
		label: "Two-factor, passkeys and keys",
		prefixes: [
			"totp",
			"disable-2fa",
			"passkey",
			"api-token",
			"ssh-key",
			"known-host",
			"access",
			"statelock",
			"encryption",
		],
	},
	{
		id: "network",
		label: "Network and publishing",
		prefixes: [
			"network",
			"gateway",
			"cloudflare",
			"lan",
			"connectivity",
			"dns",
			"app-login",
			"tailscale",
			"speedtest",
			"netflows",
		],
	},
	{
		id: "apps",
		label: "Apps and Docker",
		prefixes: [
			"stack",
			"app",
			"apps",
			"catalog",
			"docker",
			"container",
			"image",
			"registry",
			"volume",
			"settings.docker",
		],
	},
	{
		id: "machines",
		label: "Machines and consoles",
		prefixes: ["machine", "machines", "console", "iso"],
	},
	{
		id: "files",
		label: "Files, Drop and Notes",
		prefixes: ["files", "drop", "notes"],
	},
	{ id: "backups", label: "Backups", prefixes: ["backup", "storage"] },
	{
		id: "terminal",
		label: "Terminal and VS Code",
		prefixes: ["terminal", "vscode", "ssh-server", "claude"],
	},
	{
		id: "assistant",
		label: "Assistant and API",
		prefixes: ["assistant", "mcp"],
	},
	{ id: "boxes", label: "Boxes", prefixes: ["box", "hwcheck"] },
	{ id: "memory", label: "Memory & media", prefixes: ["memory", "media"] },
	{
		id: "system",
		label: "System and updates",
		prefixes: [
			"ops",
			"updates",
			"neo",
			"autoupdate",
			"maintenance",
			"changelogs",
			"vulnerabilities",
			"settings",
			"host",
			"disk",
			"datadisk",
			"system-move",
			"processes",
			"notifications",
			"audit",
			"desktop",
			"home",
			"look",
		],
	},
];

const CATEGORY_OF = new Map(
	AUDIT_CATEGORIES.flatMap(({ id, prefixes }) =>
		prefixes.map((prefix) => [prefix, id] as const),
	),
);

export function auditCategoryOf(action: string): AuditCategoryId {
	let name = action.split(" ", 1)[0] as string;
	for (;;) {
		const found = CATEGORY_OF.get(name);
		if (found) return found;
		const dot = name.lastIndexOf(".");
		if (dot < 0) return "other";
		name = name.slice(0, dot);
	}
}

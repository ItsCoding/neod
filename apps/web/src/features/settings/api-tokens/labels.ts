import type { TokenCeiling, TokenLifetime } from "@neo/shared";
import { formatDate, formatDateTime } from "@/lib/format";

/** The ceilings of a token in rising order, with the one line of help the create dialog shows for each. */
export const CEILINGS: readonly {
	value: TokenCeiling;
	label: string;
	/** One short line for the radio card. */
	summary: string;
	help: string;
}[] = [
	{
		value: "read",
		label: "Read",
		summary: "Looks only: lists, status, logs and files.",
		help: "Claude only looks: lists, status, logs and files. Nothing changes.",
	},
	{
		value: "safe",
		label: "Safe",
		summary: "Looks, and creates or edits without deploying.",
		help: "Also creates and edits: stack files, new stacks, notes, drafts, snapshots and private names that need a neod sign-in. It cannot deploy, start, stop, remove or expose anything, or set a stack to deploy by itself.",
	},
	{
		value: "control",
		label: "Control",
		summary: "Also deploys, starts and stops things.",
		help: "Also deploys, starts and stops stacks, containers and machines, makes machines and changes their hardware, builds images and reverts snapshots; sets a stack to deploy by polling or changes its branch or compose path; removes private names, web addresses and custom apps; changes a private name; serves custom apps through neod, and opens names, web addresses and LAN ports that need no neod sign-in; sets variables of a stack that deploys by itself. A deployed container runs any code with network access, so it can open its own tunnels to the internet. Every call needs you to be signed in to neod, on any network, at that moment.",
	},
	{
		value: "always",
		label: "Always",
		summary: "Everything, including delete and make public.",
		help: "Also deletes, prunes and makes things public, including a stack's webhook deploy (it opens a public name) and a stack's new private name (it starts open to the whole listener): everything the Assistant can do.",
	},
];

export const LIFETIMES: readonly { value: TokenLifetime; label: string }[] = [
	{ value: "30d", label: "30 days" },
	{ value: "90d", label: "90 days" },
	{ value: "1y", label: "1 year" },
	{ value: "none", label: "No expiry" },
];

export const ceilingLabel = (ceiling: TokenCeiling): string =>
	CEILINGS.find((c) => c.value === ceiling)?.label ?? ceiling;

/** The shell switch is for a token that may already control things (the server refuses it below Control). */
export const shellPossible = (ceiling: TokenCeiling): boolean =>
	ceiling === "control" || ceiling === "always";

/** The command that adds neo to Claude Code, with the token and the panel's own name. */
export const mcpCommand = (host: string, token: string): string =>
	`claude mcp add --transport http neod https://${host}/mcp --header "Authorization: Bearer ${token}"`;

export const dateText = (at: number): string => formatDate(at);
export const dateTimeText = (at: number): string => formatDateTime(at);

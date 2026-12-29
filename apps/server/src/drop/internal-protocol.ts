import { z } from "zod";

// What the public service (neo-drop-public) and neo say to each other over the unix socket. Types and headers only: this file
// is imported by both processes and must not reach for the database or any Drop file.

/** The guest's address as the public service saw it (every request carries it). */
export const IP_HEADER = "x-drop-client-ip";
/** The access grant `/resolve` returned; the public service keeps it in the guest's cookie and passes it back. */
export const GRANT_HEADER = "x-drop-grant";
/** The SHA-256 of a chunk (hex). */
export const SHA_HEADER = "x-drop-sha256";
/** A request for a file whose bytes the guest will not get (HEAD): it is not a download. */
export const PROBE_HEADER = "x-drop-probe";

/** One answer for everything that is not available: unknown, expired, revoked, a bad grant, an unknown route. */
export const NEUTRAL_BODY = { error: "Not available" } as const;

/** How long a grant lasts. */
export const GRANT_TTL_MS = 12 * 60 * 60 * 1000;

export const ResolveBody = z.object({
	token: z.string().min(1).max(200),
	password: z.string().max(512).optional(),
	/** What the token is for: a link (`/l/<token>`, the default) or a room (`/r/<token>`). The two are looked up apart. */
	kind: z.enum(["link", "room"]).optional(),
});
export type ResolveBody = z.infer<typeof ResolveBody>;

/** What a guest sees of a link: a title, and either the item to download or the room left for an upload. */
export const LinkViewSchema = z.discriminatedUnion("kind", [
	z.object({
		kind: z.literal("download"),
		title: z.string(),
		expiresAt: z.number(),
		item: z.object({
			id: z.string(),
			name: z.string(),
			kind: z.enum(["file", "folder", "image"]),
			size: z.number(),
			/** A folder's files (names below it, and sizes), the first few hundred. */
			files: z.array(z.object({ path: z.string(), size: z.number() })),
			moreFiles: z.number().int().nonnegative(),
			/** The page can show it: a picture or a video, by its first bytes. */
			preview: z.enum(["image", "video"]).optional(),
		}),
	}),
	/** A download link whose file is still being uploaded: nothing to take yet. */
	z.object({
		kind: z.literal("pending"),
		title: z.string(),
		expiresAt: z.number(),
	}),
	z.object({
		kind: z.literal("upload"),
		title: z.string(),
		expiresAt: z.number(),
		/** What the link can still take, in bytes. */
		remainingBytes: z.number(),
	}),
	/** A room (D3): what the page needs before the guest has given a name. */
	z.object({
		kind: z.literal("room"),
		title: z.string(),
		expiresAt: z.number(),
		/** What the room can still take, in bytes. */
		remainingBytes: z.number(),
		/** Whether members may send a file straight to each other. */
		directAllowed: z.boolean(),
	}),
]);
export type LinkView = z.infer<typeof LinkViewSchema>;

/** `POST /room/join`: the name a guest asks for (neo cleans it and picks "Guest n" when there is none). */
export const JoinBody = z.object({ label: z.string().max(200).optional() });
export type JoinBody = z.infer<typeof JoinBody>;

/** What `/room/join` answers: the member, and the grant that is the member's (it replaces the guest's cookie). */
export const JoinReply = z.object({
	member: z.object({ id: z.string(), label: z.string() }),
	grant: z.string(),
});
export type JoinReply = z.infer<typeof JoinReply>;

/** The most a guest's page may send in one WebSocket message (and the most text of a post, a little more than 64 KiB of text). */
export const WS_MESSAGE_MAX_BYTES = 64 * 1024;

export const ResolveReply = z.discriminatedUnion("state", [
	z.object({ state: z.literal("ok"), grant: z.string(), view: LinkViewSchema }),
	z.object({ state: z.literal("password"), wrong: z.boolean() }),
]);
export type ResolveReply = z.infer<typeof ResolveReply>;

export const ConfigReply = z.object({
	hostname: z.string().nullable(),
});
export type ConfigReply = z.infer<typeof ConfigReply>;

/** The unix socket Caddy's tunnel server dials for the Drop hostname: the one neo-drop-public.socket makes (owner neo-caddy, mode 0600) and passes to neo-drop-public. */
export const DROP_PUBLIC_SOCKET = "/run/neo-drop-public.sock";

/**
 * The key a rate limit counts an address under. An IPv4 address is its own key. A guest on IPv6 has a whole /64 of addresses to
 * choose from (a home or a phone gets one), so every address of a /64 shares one key: `2001:db8:1:2::/64`.
 */
export function limitKeyOf(ip: string): string {
	if (!ip.includes(":") || ip.includes(".")) return ip;
	const [headText = "", tailText] = ip.split("%")[0]?.split("::") ?? [""];
	const head = headText === "" ? [] : headText.split(":");
	const tail =
		tailText === undefined || tailText === "" ? [] : tailText.split(":");
	const groups =
		tailText === undefined
			? head
			: [
					...head,
					...Array<string>(Math.max(0, 8 - head.length - tail.length)).fill(
						"0",
					),
					...tail,
				];
	if (groups.length !== 8) return ip;
	const prefix = groups
		.slice(0, 4)
		.map((g) => Number.parseInt(g, 16).toString(16));
	return prefix.some((g) => g === "NaN") ? ip : `${prefix.join(":")}::/64`;
}

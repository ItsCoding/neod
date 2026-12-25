import type { GuestAppChoice, GuestView } from "@neo/shared";

/** Made-up guests for the tests. */
export const ROBIN_ID = "a".repeat(32);
export const KIM_ID = "b".repeat(32);
export const SPOTIFY = "aaaaaaaaaaaa";
export const PHOTOS = "bbbbbbbbbbbb";

export const APPS: GuestAppChoice[] = [
	{ id: SPOTIFY, label: "spotify", auth: "login" },
	{ id: PHOTOS, label: "photos", auth: "none" },
];

export function guest(over: Partial<GuestView> = {}): GuestView {
	return {
		id: ROBIN_ID,
		shortName: "robin",
		email: "robin@example.com",
		displayName: "Robin Example",
		state: "active",
		createdAt: 1,
		stateSince: 1,
		apps: [SPOTIFY, PHOTOS],
		inviteUntil: null,
		passkeys: [
			{
				id: "p1",
				name: "Robin’s phone",
				createdAt: 1,
				lastUsedAt: Date.now() - 60_000,
			},
		],
		sessions: [
			{
				grant: "g1",
				app: SPOTIFY,
				userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0) Mobile Safari",
				network: "lan",
				since: Date.now() - 60_000,
			},
		],
		...over,
	};
}

export const invited = (over: Partial<GuestView> = {}): GuestView =>
	guest({
		id: KIM_ID,
		shortName: "kim",
		email: "kim@example.com",
		displayName: "Kim Example",
		state: "invited",
		apps: [SPOTIFY],
		inviteUntil: Date.now() + 2 * 86_400_000,
		passkeys: [],
		sessions: [],
		...over,
	});

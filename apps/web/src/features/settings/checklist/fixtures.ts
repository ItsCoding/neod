import type { ChecklistState } from "@neo/shared";
import { type Mock, vi } from "vitest";
import type { FeatureId } from "@/lib/trpc";

// The server's answers for the setup list, for tests: names and two-factor are done, three recommended steps are open.

export const CHECKLIST_FEATURES: FeatureId[] = [
	"settings",
	"settings.network",
	"settings.storage",
	"settings.backups",
	"docker",
	"docker.tunnel",
	"gateway",
	"updates",
];

const asked = (): { query: Mock } => ({ query: vi.fn() });
const written = (): { mutate: Mock } => ({ mutate: vi.fn() });

/** The procedures the list asks, as mocks; `serveChecklist` fills them. */
export function checklistApi() {
	return {
		features: { list: asked() },
		access: { mine: asked() },
		settings: { checklist: { get: asked(), set: written() } },
		updates: { apt: { status: asked() } },
		autoUpdate: { items: asked() },
		network: {
			gateway: { status: asked() },
			tailscale: { status: asked() },
		},
		notifications: { get: asked() },
		totp: { status: asked() },
		passkeys: { list: asked() },
		cloudflare: { status: asked() },
		storage: { mounts: { list: asked() } },
		backups: { items: { summary: asked(), list: asked() } },
	};
}

export function serveChecklist(
	api: ReturnType<typeof checklistApi>,
	over: Partial<ChecklistState> & {
		/** Every step is done. */
		done?: boolean;
		settingsLevel?: "full" | "view";
	} = {},
) {
	let state: ChecklistState = {
		skipped: over.skipped ?? [],
		hidden: over.hidden ?? false,
	};
	const done = over.done ?? false;
	const answer = (mock: Mock, value: unknown) =>
		mock.mockReset().mockResolvedValue(value);
	answer(api.features.list.query, CHECKLIST_FEATURES);
	answer(api.access.mine.query, {
		levels: { settings: over.settingsLevel ?? "full" },
	});
	api.settings.checklist.get.query
		.mockReset()
		.mockImplementation(async () => state);
	api.settings.checklist.set.mutate
		.mockReset()
		.mockImplementation(async (change) => {
			if ("skip" in change)
				state = { ...state, skipped: [...state.skipped, change.skip] };
			if ("unskip" in change)
				state = {
					...state,
					skipped: state.skipped.filter((id) => id !== change.unskip),
				};
			if ("hide" in change) state = { ...state, hidden: true };
			if ("restart" in change) state = { skipped: [], hidden: false };
			return state;
		});
	answer(api.updates.apt.status.query, {
		securityUpdates: { enabled: done, installed: true },
	});
	answer(api.autoUpdate.items.query, { items: [] });
	answer(api.network.gateway.status.query, {
		names: { base: "example.com" },
		panelUrl: "https://neo.example.com",
		certificate: { state: "valid" },
	});
	answer(api.network.tailscale.status.query, {
		installed: true,
		backend: done ? "running" : "needs-login",
		dnsName: done ? "neo-host.example-tailnet.ts.net" : null,
	});
	answer(api.notifications.get.query, {
		smtp: done ? { user: "", passwordSet: false } : null,
		events: { "backup.failed": true },
		push: { devices: [], reachable: 0 },
	});
	answer(api.totp.status.query, { enabled: true });
	answer(api.passkeys.list.query, { passkeys: [] });
	answer(api.cloudflare.status.query, {
		configured: false,
		token: null,
		tunnel: null,
	});
	answer(api.storage.mounts.list.query, [
		{ spec: { name: "nas" }, status: { state: "mounted" } },
	]);
	answer(api.backups.items.summary.query, {
		repository: { state: "missing", share: "nas", lastCheckOk: null },
		counts: { protected: 0, incomplete: 0 },
	});
}

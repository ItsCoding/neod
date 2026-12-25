import { AttentionItem } from "@neo/shared";
import { describe, expect, test } from "vitest";
import {
	HEADER_WATCH_FIRST_MS,
	HEADER_WATCH_INTERVAL_MS,
	HeaderBackupWatch,
} from "./header-watch.js";

// Home's item "the disk's header has no backup on the NAS" while the state lock is configured (review 5, I5): a pending marker the root
// CLI leaves while a copy is owed after a keyslot change, or no copy on the share of the Docker backups.

function setup(
	over: {
		mount?: string | null;
		copies?: number;
		pending?: boolean;
		shareHasFiles?: boolean;
		fail?: boolean;
	} = {},
) {
	const state = {
		mount: over.mount === undefined ? "nas" : over.mount,
		copies: over.copies ?? 1,
		pending: over.pending ?? false,
		shareHasFiles: over.shareHasFiles ?? true,
		fail: over.fail ?? false,
	};
	const timers: Array<{ fn: () => void; ms: number; repeat: boolean }> = [];
	const watch = new HeaderBackupWatch({
		mount: async () => {
			if (state.fail) throw new Error("db closed");
			return state.mount;
		},
		copies: async () => state.copies,
		pending: async () => state.pending,
		shareHasFiles: async () => state.shareHasFiles,
		log: { warn: () => {} },
		setTimer: (fn, ms) => {
			timers.push({ fn, ms, repeat: false });
			return timers.length;
		},
		setRepeat: (fn, ms) => {
			timers.push({ fn, ms, repeat: true });
			return timers.length;
		},
		clearTimer: () => {},
	});
	return { watch, state, timers };
}

describe("HeaderBackupWatch", () => {
	test("nothing before the first look, and none while a copy is on the share and nothing is owed", async () => {
		const s = setup();
		expect(s.watch.attention()).toEqual([]);
		await s.watch.run();
		expect(s.watch.attention()).toEqual([]);
	});

	test("a marker left by a keyslot change is an item that names the command, until a copy clears it", async () => {
		const s = setup({ pending: true });
		await s.watch.run();
		const [item] = s.watch.attention();
		expect(AttentionItem.safeParse(item).success).toBe(true);
		expect(item).toMatchObject({
			id: "state-lock-header-owed",
			level: "warn",
			href: "/backups",
		});
		expect(item?.detail).toContain("sudo neo-unlock header-backup");
		s.state.pending = false;
		await s.watch.run();
		expect(s.watch.attention()).toEqual([]);
	});

	test("no copy on a share that is there is an item; delete the copy and it appears", async () => {
		const s = setup({ copies: 0 });
		await s.watch.run();
		const [item] = s.watch.attention();
		expect(item).toMatchObject({ id: "state-lock-header-none", level: "warn" });
		expect(item?.detail).toContain("nas");
		expect(item?.detail).toContain("sudo neo-unlock header-backup");
	});

	test("a share that looks empty may simply be down: no item for what cannot be told", async () => {
		const s = setup({ copies: 0, shareHasFiles: false });
		await s.watch.run();
		expect(s.watch.attention()).toEqual([]);
	});

	test("without a backup share the item says to set one up", async () => {
		const s = setup({ mount: null });
		await s.watch.run();
		const [item] = s.watch.attention();
		expect(item?.id).toBe("state-lock-header-none");
		expect(item?.detail).toMatch(/set up the backup repository/i);
	});

	test("a look that fails keeps the last answer", async () => {
		const s = setup({ pending: true });
		await s.watch.run();
		s.state.fail = true;
		await s.watch.run();
		expect(s.watch.attention()).toHaveLength(1);
	});

	test("it looks a minute and a half after the start and every ten minutes", () => {
		const s = setup();
		s.watch.start();
		expect(s.timers).toEqual([
			{ fn: expect.any(Function), ms: HEADER_WATCH_FIRST_MS, repeat: false },
			{ fn: expect.any(Function), ms: HEADER_WATCH_INTERVAL_MS, repeat: true },
		]);
		expect(HEADER_WATCH_FIRST_MS).toBe(90_000);
		expect(HEADER_WATCH_INTERVAL_MS).toBe(600_000);
	});
});

describe("HeaderBackupWatch on a host that is not encrypted (yet)", () => {
	test("no item while the host is not encrypted, the item once it is", async () => {
		const state = { on: false };
		const watch = new HeaderBackupWatch({
			enabled: () => state.on,
			mount: async () => null,
			copies: async () => 0,
			pending: async () => false,
			shareHasFiles: async () => true,
			log: { warn: () => {} },
		});
		await watch.run();
		expect(watch.attention()).toEqual([]);
		state.on = true;
		await watch.run();
		expect(watch.attention().map((i) => i.id)).toEqual([
			"state-lock-header-none",
		]);
		state.on = false;
		expect(watch.attention()).toEqual([]);
	});
});

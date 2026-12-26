import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { appsOfQuery, refreshFor } from "./refresh";

/** Every source file of the web app, as text. */
const sources = import.meta.glob(["../../**/*.ts", "../../**/*.tsx"], {
	query: "?raw",
	import: "default",
	eager: true,
}) as Record<string, string>;

describe("what a changed level reads again", () => {
	it("knows the apps of every query key the web app has", () => {
		const firsts = new Set<string>();
		const defined =
			/(?:queryKey|Keys?)\s*[:=]\s*(?:\([^)]*\)\s*(?::[^=]*)?=>\s*)?\[\s*"([^"]+)"/g;
		for (const [path, text] of Object.entries(sources)) {
			if (/\.test\.|test-utils|harness|fixtures/.test(path)) continue;
			for (const found of text.matchAll(defined))
				firsts.add(found[1] as string);
		}
		expect(firsts.size).toBeGreaterThan(30);
		expect([...firsts].filter((first) => !appsOfQuery([first]))).toEqual([]);
	});

	/** A query that was read once and that something on the page shows. */
	async function shown(
		client: QueryClient,
		queryKey: readonly unknown[],
		meta?: Record<string, unknown>,
	) {
		const read = vi.fn().mockResolvedValue("x");
		const observer = new QueryObserver(client, {
			queryKey,
			queryFn: read,
			...(meta && { meta }),
		});
		observer.subscribe(() => {});
		await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
		return read;
	}

	it("reads the changed apps' queries again and leaves the others", async () => {
		const client = new QueryClient();
		const docker = await shown(client, ["docker", "stacks"]);
		const files = await shown(client, ["files", "home"]);
		const access = await shown(client, ["access", "mine"]);
		const open = await shown(client, ["auth", "status"]);
		const unknown = await shown(client, ["something-new"]);
		refreshFor(client, ["docker"]);
		await vi.waitFor(() => expect(docker).toHaveBeenCalledTimes(2));
		// what no list names is read again whatever changed
		expect(unknown).toHaveBeenCalledTimes(2);
		expect([files, access, open].map((r) => r.mock.calls.length)).toEqual([
			1, 1, 1,
		]);
	});

	it("reads at once what another app's level trims: the LAN's map and the desktop's services", async () => {
		const client = new QueryClient();
		const map = await shown(client, ["lan", "topology"]);
		const services = await shown(client, ["desktop", "services"]);
		const devices = await shown(client, ["lan", "settings"]);
		refreshFor(client, ["docker"]);
		await vi.waitFor(() => expect(map).toHaveBeenCalledTimes(2));
		await vi.waitFor(() => expect(services).toHaveBeenCalledTimes(2));
		expect(devices).toHaveBeenCalledTimes(1);
		refreshFor(client, ["machines"]);
		await vi.waitFor(() => expect(map).toHaveBeenCalledTimes(3));
		expect(services).toHaveBeenCalledTimes(2);
	});

	it("reads the computers of Activity again when Settings changes: why an update failed goes by it", async () => {
		const client = new QueryClient();
		const computers = await shown(client, ["activity", "boxes"]);
		const history = await shown(client, ["activity", "history"]);
		refreshFor(client, ["settings"]);
		await vi.waitFor(() => expect(computers).toHaveBeenCalledTimes(2));
		expect(history).toHaveBeenCalledTimes(1);
	});

	it("makes nothing anew that was made once, and keeps what is being typed", async () => {
		const client = new QueryClient();
		const invite = await shown(client, ["memory-invite", 1], { once: true });
		client.setQueryData(["home", "today-draft"], { title: "buy a new lamp" });
		client.setQueryData(["notes", "old"], "shown by nothing");
		refreshFor(client, ["memory", "notes"]);
		expect(client.getQueryData(["home", "today-draft"])).toEqual({
			title: "buy a new lamp",
		});
		expect(client.getQueryData(["notes", "old"])).toBeUndefined();
		expect(invite).toHaveBeenCalledTimes(1);
	});
});

import { NeoError } from "@neo/shared";
import { describe, expect, test } from "vitest";
import type { CaddyAdmin } from "../ports.js";

const SAMPLE = {
	admin: { listen: "unix//run/neo-caddy/admin.sock|0660" },
	apps: { http: { servers: { internal: { listen: ["127.0.0.1:8443"] } } } },
};

/**
 * Run against every CaddyAdmin adapter: the mock, the real client over a fake admin socket, and (in
 * tests/integration-real) the real client over the real socket. `up` is a fresh Caddy with whatever it starts with;
 * `down` one that cannot be reached.
 */
export function runGatewayContract(
	label: string,
	fixtures: { up: () => CaddyAdmin; down: () => CaddyAdmin },
): void {
	describe(`CaddyAdmin contract (${label})`, () => {
		test("ping has a version", async () => {
			const { version } = await fixtures.up().ping();
			expect(version).toMatch(/^v?\d|^unknown$/);
		});

		test("the upstreams are a list", async () => {
			expect(await fixtures.up().upstreams()).toEqual(expect.any(Array));
		});

		test("load then config round-trips", async () => {
			const caddy = fixtures.up();
			await caddy.load(SAMPLE);
			expect(await caddy.config()).toEqual(SAMPLE);
		});

		test("a second load replaces the first, including with force", async () => {
			const caddy = fixtures.up();
			await caddy.load(SAMPLE);
			const other = {
				admin: SAMPLE.admin,
				apps: {
					http: { servers: { redirect: { listen: ["127.0.0.1:8080"] } } },
				},
			};
			await caddy.load(other, { force: true });
			expect(await caddy.config()).toEqual(other);
		});

		test("a Caddy that is down is UNAVAILABLE for every call", async () => {
			const caddy = fixtures.down();
			for (const call of [
				() => caddy.ping(),
				() => caddy.config(),
				() => caddy.load(SAMPLE),
				() => caddy.upstreams(),
			]) {
				await expect(call()).rejects.toMatchObject({
					code: "UNAVAILABLE",
					name: NeoError.name,
				});
			}
		});
	});
}

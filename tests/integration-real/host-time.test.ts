import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { askHelper } from "./ask-helper.js";
import { run, sh, skipRealHost } from "./helpers.js";
import {
	installNeo,
	type NeoHost,
	PASSWORD,
	removeNeoHost,
} from "./neo-host.js";
import { waitFor } from "./vm-api.js";

// Settings > Date, time & name on a real host: neo-helper sets the zone, neod restarts by itself and runs with it.

const remote = `/var/tmp/neo-time-test-${process.pid}`;

interface TimeView {
	zone: string;
	ntp: { supported: boolean; enabled: boolean };
	running: { id: string; zone: string };
	helper: string;
}

describe.skipIf(skipRealHost)("the server's time zone", () => {
	let host: NeoHost;
	let before = "UTC";

	beforeAll(async () => {
		before = sh("timedatectl show --property=Timezone --value").trim();
		host = await installNeo(remote, ["home", "settings"]);
	}, 15 * 60_000);

	afterAll(() => {
		run(["timedatectl", "set-timezone", before]);
		if (host) removeNeoHost(host);
	}, 300_000);

	const view = () => host.api.query<TimeView>("host.time.get");

	it("reads the zone without root and finds a helper that knows the changes", () => {
		expect(view()).toMatchObject({
			zone: before,
			running: { zone: before },
			helper: "ready",
		});
		expect(host.api.query<string[]>("host.timezones")).toContain(
			"Europe/Lisbon",
		);
	});

	it("refuses a path, in the server and again in the helper", () => {
		const zone = "../../etc/passwd";
		host.api.do("auth.confirm", { password: PASSWORD });
		const answer = host.api.mutate("host.timezone.set", { zone });
		expect(answer.error?.data?.code).toBe("BAD_REQUEST");
		expect(askHelper("host.timezone.set", { zone })).toMatchObject({
			ok: false,
			error: { code: "INVALID" },
		});
		expect(view().zone).toBe(before);
	});

	it("sets the zone, neod comes back by itself and runs with it", async () => {
		const started = view().running.id;
		host.api.do("auth.confirm", { password: PASSWORD });
		expect(host.api.do("host.timezone.set", { zone: "Europe/Lisbon" })).toEqual(
			{ replaces: started },
		);
		const after = await waitFor(
			"neod to start again",
			() => {
				try {
					const now = view();
					return now.running.id === started ? null : now;
				} catch {
					return null;
				}
			},
			90_000,
		);
		expect(after).toMatchObject({
			zone: "Europe/Lisbon",
			running: { zone: "Europe/Lisbon" },
		});
		expect(sh("timedatectl show --property=Timezone --value").trim()).toBe(
			"Europe/Lisbon",
		);
		expect(sh("date +%Z").trim()).toMatch(/^WE[ST]+$/);
	});

	it("says what the host says about automatic time", () => {
		const { ntp } = view();
		// a container has no time service: the switch is off the page there
		if (ntp.supported) return;
		const answer = host.api.mutate("host.ntp.set", { enabled: true });
		expect(answer.error?.message).toContain(
			"The host did not change automatic time",
		);
	});
});

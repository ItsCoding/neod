// The search over seven days in a real journal, read by the real root helper with the real journalctl.

import assert from "node:assert/strict";
import { join } from "node:path";
import { eventually, Panel } from "./panel.mjs";
import { plainVm } from "./restart.mjs";
import { HERE } from "./vm.mjs";

const LINES = 300_000;
const NEEDLE = "power-proof-needle [old] at the far end";

/** Stops the next journalctl that reads entries in its middle (the helper looks for the words itself), so that it is still there when it is no longer wanted. */
const hold = (vm) =>
	vm.sh(`rm -f /run/proof-held; systemctl reset-failed proof-hold 2>/dev/null || true
systemd-run --quiet --collect --expand-environment=no --unit=proof-hold bash -c 'until p="$(pgrep -af "^([^ ]*/)?journalctl " | grep -v list-boots | head -n 1 | cut -d" " -f1)"; [ -n "$p" ]; do sleep 0.01; done; kill -STOP "$p"; echo "$p" >/run/proof-held'`);
const held = (vm) =>
	Number(vm.until("a reading is held", "cat /run/proof-held", 30, 300));
/** Sooner than the 25 seconds after which the helper ends a reading by itself. */
const gone = (vm, pid) =>
	eventually(
		`journalctl ${pid} was ended`,
		() => vm.try(`[ ! -d /proc/${pid} ]`).code === 0,
		10,
	);

export async function logs(group) {
	const vm = plainVm("logs", group);
	const panel = await Panel.open(vm, group);
	const { page } = panel;
	let card;
	let list;

	/** Everything of the last seven days. */
	const openWeek = async () => {
		await page.goto(`${panel.at}/settings/logs`);
		card = panel.settings.locator(".lg-card").first();
		list = card.getByRole("list", { name: "System log" });
		await card.getByLabel("From", { exact: true }).selectOption("all");
		await card.getByLabel("How serious").selectOption("7");
		await card.getByLabel("Time").selectOption("7d");
		await list.getByRole("listitem").first().waitFor({ timeout: 60_000 });
	};
	const search = async (text) => {
		await card.getByLabel("Search").fill(text);
		await card.getByRole("button", { name: "Search" }).click();
	};

	await group.case("L0", "a week of log lines is in the journal", async () => {
		vm.put(join(HERE, "guest/week.py"), "/root/proof/week.py");
		vm.sh(
			`dir="/var/log/journal/$(cat /etc/machine-id)"; journalctl --flush
python3 -I /root/proof/week.py ${LINES} | "$(command -v systemd-journal-remote || echo /lib/systemd/systemd-journal-remote)" -o "$dir/week.journal" - 2>&1 | tail -n 2
chgrp systemd-journal "$dir/week.journal"; chmod 0640 "$dir/week.journal"; ls -lh "$dir"`,
			{ timeoutS: 600 },
		);
		const there = Number(
			vm.sh("journalctl -q --no-pager -o cat -t busy-app --since -7d | wc -l"),
		);
		assert.equal(there, LINES);
		group.note(vm.sh("journalctl --disk-usage"));
	});

	await group.case(
		"L1",
		"a line of nearly seven days ago is found, and the page says how far it looked",
		async () => {
			await openWeek();
			let steps = 0;
			const now = new Set();
			let most = 0;
			const isStep = (request) => request.url().includes("ops.journal.read");
			page.on("request", (request) => {
				if (!isStep(request)) return;
				steps += 1;
				now.add(request);
				most = Math.max(most, now.size);
			});
			for (const over of ["requestfinished", "requestfailed"])
				page.on(over, (request) => now.delete(request));
			const from = Date.now();
			await search(NEEDLE);
			const said = card.getByText(/Looked back to .* Still looking\./).first();
			await said.waitFor({ timeout: 60_000 });
			group.note(await said.innerText());
			// nobody presses anything
			await list.getByText(NEEDLE).first().waitFor({ timeout: 200_000 });
			group.note(
				`found after ${steps} steps in ${Math.round((Date.now() - from) / 1000)} s, among ${LINES} lines, without a click`,
			);
			assert.equal(most, 1, "two steps ran at once");
			assert.equal(
				await list.getByRole("listitem").count(),
				1,
				"something else was found too",
			);
		},
		{ needs: ["L0"] },
	);

	await group.case(
		"L2",
		"a reading nobody waits for is ended: the search is replaced, stopped, or the page is gone",
		async () => {
			await openWeek();
			hold(vm);
			await search("power-proof-nowhere");
			const replaced = held(vm);
			await search(NEEDLE);
			await gone(vm, replaced);
			// that one goes on by itself
			hold(vm);
			const stopped = held(vm);
			await card.getByRole("button", { name: "Stop", exact: true }).click();
			await gone(vm, stopped);
			hold(vm);
			await card.getByRole("button", { name: "Go on looking" }).click();
			const left = held(vm);
			await page.goto("about:blank");
			await gone(vm, left);
			group.note(`journalctl ${replaced}, ${stopped} and ${left} were ended`);
		},
		{ needs: ["L0"] },
	);
}

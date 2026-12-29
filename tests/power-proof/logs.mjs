// The search over seven days in a real journal, read by the real root helper with the real journalctl.

import assert from "node:assert/strict";
import { join } from "node:path";
import { eventually, Panel } from "./panel.mjs";
import { plainVm } from "./restart.mjs";
import { HERE } from "./vm.mjs";

const LINES = 300_000;
const NEEDLE = "power-proof-needle [old] at the far end";

const readers = (vm) => Number(vm.sh("pgrep -xc journalctl || true"));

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
			const from = Date.now();
			await search(NEEDLE);
			const found = list.getByText(NEEDLE).first();
			const more = card.getByRole("button", { name: "Go on looking" });
			let steps = 1;
			for (; ; steps++) {
				// either the line or the way on: never an empty list without a word
				await found.or(more).first().waitFor({ timeout: 60_000 });
				if (await found.isVisible()) break;
				if (steps === 1)
					group.note(
						await card
							.getByText(/Looked back to/)
							.first()
							.innerText(),
					);
				assert.ok(steps < 200, "not found after 200 steps");
				await more.click();
				await page.waitForTimeout(150);
				await eventually(
					"the step is over",
					async () =>
						(await found.isVisible()) ||
						(await more.getAttribute("aria-busy").catch(() => null)) !== "true",
				);
			}
			group.note(
				`found after ${steps} steps in ${Math.round((Date.now() - from) / 1000)} s, among ${LINES} lines`,
			);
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
		"a search that is replaced, and one whose page is closed, leave no journalctl behind",
		async () => {
			await openWeek();
			const old = "power-proof-nowhere";
			await search(old);
			const during = readers(vm);
			await search(NEEDLE);
			await card
				.getByText(/Looked back to/)
				.or(list.getByText(NEEDLE))
				.first()
				.waitFor({ timeout: 60_000 });
			await eventually("no journalctl is left", () => readers(vm) === 0, 10);
			await search(old);
			const again = readers(vm);
			await page.goto("about:blank");
			await eventually("no journalctl is left", () => readers(vm) === 0, 5);
			// a reading may be over before ssh has looked: said, not hidden
			group.note(`journalctl seen during the readings: ${during}, ${again}`);
		},
		{ needs: ["L0"] },
	);
}

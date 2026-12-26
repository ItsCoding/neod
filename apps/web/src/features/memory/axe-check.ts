import { expect } from "vitest";
import { axe } from "vitest-axe";

/** The axe check over what is on the screen, dialogs included. A card on its own stands outside the app's landmarks. */
export async function passesAxe() {
	const { violations } = await axe(document.body, {
		rules: { region: { enabled: false } },
	});
	expect(
		violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html).join(" | ")}`),
	).toEqual([]);
}

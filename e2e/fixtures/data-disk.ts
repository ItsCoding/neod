import type { Page } from "@playwright/test";
import { driveLayoutDigest } from "../../packages/shared/dist/drives.js";
import { expect } from "./mock-server.ts";
import { PASSWORD } from "./session.ts";

/** Calls a procedure as the signed-in page does; the token is the one of the session as it is now. */
export const mutate = (page: Page, path: string, input: unknown) =>
	page.evaluate(
		async ({ path, input }) => {
			const me = await (await fetch("/trpc/auth.me")).json();
			const answer = await fetch(`/trpc/${path}`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"x-neo-csrf": me.result.data.csrfToken,
				},
				body: JSON.stringify(input),
			});
			return { status: answer.status, text: await answer.text() };
		},
		{ path, input },
	);
export const read = (page: Page, path: string) =>
	page.evaluate(
		async (path) => (await (await fetch(`/trpc/${path}`)).json()).result.data,
		path,
	);

/** Sets the mock host's spare drive up as the data disk "Archive". */
export async function dataDisk(page: Page) {
	const { drives } = await read(page, "disk.drives");
	const spare = drives.find((d: { id: string }) => d.id.startsWith("ST4000VN"));
	const { key: _key, ...facts } = spare;
	const confirmed = await mutate(page, "auth.confirm", { password: PASSWORD });
	expect(confirmed.status, confirmed.text).toBe(200);
	const made = await mutate(page, "disk.data.attach", {
		mode: "erase",
		driveId: spare.id,
		expect: driveLayoutDigest(facts),
		name: "Archive",
		confirm: `erase ${spare.path.slice(5)}`,
	});
	expect(made.status, made.text).toBe(200);
	await expect
		.poll(
			async () => (await read(page, "disk.data.list")).disks[0]?.state ?? null,
			{ timeout: 30_000 },
		)
		.toBe("ready");
}

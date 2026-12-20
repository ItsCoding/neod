import type { CatalogDetails } from "@neo/shared";
import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { app, catalogList, summary } from "../fixtures";
import type { Api } from "../test-utils";

/** A server with one app, a gateway, two domains and three places for folders. */
export function setupWizard(api: Api, over: Partial<CatalogDetails> = {}) {
	api.catalog.list.query.mockResolvedValue(catalogList([summary("gallery")]));
	api.catalog.get.query.mockResolvedValue(app(over));
	api.catalog.context.query.mockResolvedValue({
		homeSuffix: "lab.example.org",
		zones: ["example.org", "family.dev"],
		serverAddress: "192.168.1.50",
		locations: [
			{
				id: "local",
				label: "This server (local disk)",
				path: "/srv/data",
				freeBytes: 400e9,
			},
			{
				id: "nas:media",
				label: "NAS share media",
				path: "/mnt/neo/media",
				freeBytes: 9e12,
			},
		],
	});
	api.stacks.list.query.mockResolvedValue([{ name: "taken" }]);
}

export const next = () => screen.getByRole("button", { name: "Continue" });

/** From the first step, fills what is required and goes on `steps` times. */
export async function walk(steps: number) {
	await userEvent.type(
		await screen.findByLabelText("Admin email"),
		"a@example.org",
	);
	for (let i = 0; i < steps; i++) await userEvent.click(next());
}

import type { FilePlace, FilesHome } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { withFavorites } from "./favorites";

const list = [
	{ path: "/home/user", label: "Home" },
	{ path: "/home/user/docs", label: "Papers" },
];
describe("withFavorites", () => {
	it("shows the new list at once, before the server has answered", () => {
		const home = {
			home: "/home/user",
			places: [
				{
					id: "home",
					group: "favorites",
					label: "Home",
					path: "/home/user",
				},
				{
					id: "shares",
					group: "locations",
					label: "Shares",
					path: "/mnt/neo",
				},
			] as FilePlace[],
			favorites: [list[0]],
		} as unknown as FilesHome;
		const next = withFavorites(home, list);
		expect(next.places.map((p) => [p.id, p.label])).toEqual([
			["home", "Home"],
			["fav:1", "Papers"],
			["shares", "Shares"],
		]);
		expect(next.favorites).toBe(list);
	});
});

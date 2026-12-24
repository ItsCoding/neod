import type { FilePlace, FilesHome } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { placed, withFavorites } from "./favorites";

const list = [
	{ path: "/home/user", label: "Home" },
	{ path: "/home/user/docs", label: "Papers" },
];
const paths = (favorites: readonly { path: string }[]) =>
	favorites.map((f) => f.path);

describe("placed", () => {
	it("adds at the end, named after the folder", () => {
		expect(placed(list, ["/srv/stacks"]).at(-1)).toEqual({
			path: "/srv/stacks",
			label: "stacks",
		});
		expect(placed(list, ["/"]).at(-1)?.label).toBe("/");
	});

	it("moves one that is in the list, keeping its name, and never adds it twice", () => {
		const moved = placed(list, ["/home/user/docs"], 0);
		expect(paths(moved)).toEqual(["/home/user/docs", "/home/user"]);
		expect(moved[0]?.label).toBe("Papers");
		expect(paths(placed(list, ["/home/user"], 2))).toEqual([
			"/home/user/docs",
			"/home/user",
		]);
	});
});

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

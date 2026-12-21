import { EMPTY_STORAGE_LAYOUT, type StorageLayout } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { labelError, nextLayout, roleHolder, roleOf } from "./layout-edit";

const layout = (over: Partial<StorageLayout> = {}): StorageLayout => ({
	...EMPTY_STORAGE_LAYOUT,
	neoShare: "nas",
	homeShare: "private",
	labels: { nas: "neo", private: "Personal" },
	boxFolders: { local: "neo-host" },
	...over,
});

describe("roleOf and roleHolder", () => {
	it("names the role a share has, and the other share that holds a role", () => {
		const l = layout();
		expect(roleOf(l, "nas")).toBe("neod");
		expect(roleOf(l, "private")).toBe("home");
		expect(roleOf(l, "movies")).toBeNull();
		expect(roleHolder(l, "neod", "movies")).toBe("nas");
		expect(roleHolder(l, "neod", "nas")).toBeNull();
		expect(
			roleHolder(layout({ homeShare: null }), "home", "movies"),
		).toBeNull();
	});
});

describe("nextLayout", () => {
	it("gives a role to a share and takes it from the share that held it, so the two roles stay exclusive", () => {
		const next = nextLayout(layout(), "movies", "neod", "");
		expect(next.neoShare).toBe("movies");
		expect(next.homeShare).toBe("private");
		const home = nextLayout(layout(), "nas", "home", "");
		expect(home.homeShare).toBe("nas");
		expect(home.neoShare).toBeNull();
	});

	it("clears a role when the share gets none", () => {
		const next = nextLayout(layout(), "nas", null, "neo");
		expect(next.neoShare).toBeNull();
		expect(next.homeShare).toBe("private");
	});

	it("saves a display name trimmed, and an empty one falls back to the mount name by being removed", () => {
		expect(nextLayout(layout(), "nas", "neod", "  Backups  ").labels.nas).toBe(
			"Backups",
		);
		const cleared = nextLayout(layout(), "nas", "neod", "   ");
		expect(cleared.labels).not.toHaveProperty("nas");
		expect(cleared.labels.private).toBe("Personal");
	});

	it("keeps the box folders as they are", () => {
		expect(nextLayout(layout(), "movies", null, "").boxFolders).toEqual({
			local: "neo-host",
		});
	});

	it("does not change the layout it is given", () => {
		const before = layout();
		nextLayout(before, "movies", "neod", "x");
		expect(before.neoShare).toBe("nas");
		expect(before.labels.nas).toBe("neo");
	});
});

describe("labelError", () => {
	it("accepts an empty name (the mount name is used) and up to 40 characters", () => {
		expect(labelError("")).toBeUndefined();
		expect(labelError("x".repeat(40))).toBeUndefined();
	});

	it("refuses more than 40 characters and control characters", () => {
		expect(labelError("x".repeat(41))).toBeDefined();
		expect(labelError("a\tb")).toBeDefined();
	});
});

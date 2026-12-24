import { LOOK_CUSTOM_MAX } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { setting } from "../db/schema.js";
import { LookStore } from "./store.js";

const UUID = "0b6f5a1e-2c3d-4e5f-8a9b-0c1d2e3f4a5b";
const OTHER = "1c7a6b2f-3d4e-4f60-9bac-1d2e3f4a5b6c";

let db: Db;
let look: LookStore;
beforeEach(() => {
	db = openDb(":memory:");
	runMigrations(db);
	look = new LookStore(db, () => 1000);
});
afterEach(() => {
	db.$client.close();
});

const put = (key: string, value: unknown) =>
	db.insert(setting).values({ key, value, updatedAt: 1 }).run();
const hex = (n: number): `#${string}` => `#${n.toString(16).padStart(6, "0")}`;

describe("nothing stored", () => {
	test("reads as nothing picked", () => {
		expect(look.local()).toEqual({});
		expect([...look.machineColors()]).toEqual([]);
		expect(look.custom()).toEqual([]);
	});
});

describe("this server", () => {
	test("keeps what was changed and nothing else", () => {
		// the name that is shown already and no colour: nothing is picked
		look.renameLocal({ name: "neo-host", color: null }, "neo-host");
		expect(look.local()).toEqual({});
		look.renameLocal({ name: "Big one", color: null }, "neo-host");
		expect(look.local()).toEqual({ name: "Big one" });
		look.renameLocal({ name: "Big one", color: "teal" }, "neo-host");
		expect(look.local()).toEqual({ name: "Big one", color: "teal" });
		// back to the host name: none picked, so it follows the host name again
		look.renameLocal({ name: "neo-host", color: "teal" }, "neo-host");
		expect(look.local()).toEqual({ color: "teal" });
		// a picked blue stays picked
		look.renameLocal({ name: "neo-host", color: "blue" }, "neo-host");
		expect(look.local()).toEqual({ color: "blue" });
		// and "No colour" takes it away again, the name as it is
		look.renameLocal({ color: null }, "neo-host");
		expect(look.local()).toEqual({});
		// blue picked from no colour is picked too, though it is what this server is drawn with anyway
		look.renameLocal({ color: "blue" }, "neo-host");
		expect(look.local()).toEqual({ color: "blue" });
	});

	test("refuses a name or a colour the schemas refuse", () => {
		for (const bad of [
			{ name: "", color: "blue" },
			{ name: "local", color: "blue" },
			{ name: "Attic", color: "red;" },
		])
			expect(() => look.renameLocal(bad as never, "neo-host")).toThrow();
		expect(look.local()).toEqual({});
	});
});

describe("machines", () => {
	test("a colour is kept by UUID and goes with null", () => {
		look.setMachineColor(UUID, "#123456");
		look.setMachineColor(OTHER, "sand");
		expect(look.machineColors().get(UUID)).toBe("#123456");
		look.setMachineColor(UUID, null);
		expect([...look.machineColors()]).toEqual([[OTHER, "sand"]]);
	});

	test("refuses a colour or an id the schemas refuse", () => {
		expect(() => look.setMachineColor(UUID, "url(x)" as never)).toThrow();
		expect(() => look.setMachineColor("haos", "red")).toThrow();
		expect([...look.machineColors()]).toEqual([]);
	});
});

describe("own colours", () => {
	test("kept in order, once each, at most 24", () => {
		look.addCustom("#000001");
		look.addCustom("#000002");
		expect(look.addCustom("#000001")).toEqual(["#000001", "#000002"]);
		for (let i = 3; i <= LOOK_CUSTOM_MAX; i++) look.addCustom(hex(i));
		expect(look.custom()).toHaveLength(24);
		expect(() => look.addCustom("#ffffff")).toThrowError(
			expect.objectContaining({ code: "CONFLICT" }),
		);
		// one that is there already is no 25th
		expect(look.addCustom("#000002")).toHaveLength(24);
		expect(look.removeCustom("#000001")).not.toContain("#000001");
		expect(look.addCustom("#ffffff")).toContain("#ffffff");
		expect(() => look.addCustom("red" as never)).toThrow();
	});
});

describe("a broken stored value", () => {
	test("text that is not JSON reads as nothing picked, and can be written over", () => {
		for (const key of ["look.local", "look.machines", "look.custom"])
			db.$client
				.prepare(
					"INSERT INTO setting (key, value, updated_at) VALUES (?, '{oops', 1)",
				)
				.run(key);
		expect(look.local()).toEqual({});
		expect([...look.machineColors()]).toEqual([]);
		expect(look.custom()).toEqual([]);
		look.addCustom("#000001");
		expect(look.custom()).toEqual(["#000001"]);
	});

	test.each([null, 7, "blue", ["x"]])("%j reads as nothing picked", (value) => {
		put("look.local", value ?? "null");
		put("look.machines", value ?? "null");
		expect(look.local()).toEqual({});
		expect([...look.machineColors()]).toEqual([]);
	});

	test("only the good parts are read", () => {
		put("look.local", { name: "<b>\n", color: "teal" });
		put("look.machines", {
			[UUID]: "url(https://example.com)",
			[OTHER]: "red",
			haos: "red",
		});
		put("look.custom", ["#00000A", "#000001", 5, "red", "#000001"]);
		expect(look.local()).toEqual({ color: "teal" });
		expect([...look.machineColors()]).toEqual([[OTHER, "red"]]);
		expect(look.custom()).toEqual(["#000001"]);
	});
});

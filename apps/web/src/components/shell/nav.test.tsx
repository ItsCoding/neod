import { describe, expect, it } from "vitest";
import { hostLabel, hostName } from "./nav";

describe("what the shell calls this server", () => {
	const info = { hostname: "neo-host", os: "Debian 13" };

	it("is the name the owner gave it, else its host name", () => {
		expect(hostName(info)).toBe("neo-host");
		expect(hostName({ ...info, name: "Attic" })).toBe("Attic");
		expect(hostLabel(info)).toBe("neo-host · Debian 13");
		expect(hostLabel({ ...info, name: "Attic" })).toBe("Attic · Debian 13");
	});
});

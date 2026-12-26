import { describe, expect, it } from "vitest";
import { detectLanguage } from "./language.js";

describe("detectLanguage", () => {
	it("tells German, English and code", () => {
		expect(
			detectLanguage(
				"Der Dienst startet nicht, weil die Datei für das Zertifikat fehlt.",
			),
		).toBe("de");
		expect(
			detectLanguage(
				"The service does not start because the file of the certificate is gone.",
			),
		).toBe("en");
		expect(
			detectLanguage(
				"export function add(a: number, b: number) {\n\treturn a + b;\n}",
			),
		).toBe("code");
	});

	it("takes a German log in a code block for code", () => {
		const log = [
			"```",
			"03:14:07 neo-host sshd[812]: Verbindung abgelehnt (Port=22)",
			"03:14:09 neo-host sshd[812]: Anmeldung fehlgeschlagen (Benutzer=user)",
			"```",
		].join("\n");
		expect(detectLanguage(log)).toBe("code");
	});

	it("calls an empty text unclear", () => {
		expect(detectLanguage("")).toBe("unclear");
		expect(detectLanguage("\n  \n")).toBe("unclear");
		expect(detectLanguage("Zertifikat erneuert")).toBe("unclear");
	});
});

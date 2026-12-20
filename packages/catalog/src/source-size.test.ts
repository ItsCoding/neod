import { expect, test } from "vitest";
import {
	convertCaprover,
	convertCasaOS,
	convertCompose,
	convertDokploy,
	convertRuntipi,
	convertUmbrel,
	setupsOf,
	splitSetup,
} from "./index.js";
import { plain } from "./source.js";

test.each([65536, 4194304])(
	"bounded conversion and normalization at %i bytes",
	{ timeout: 60000 },
	(size) => {
		for (const unit of ["[", "x", "$:{:/", "_", " ("]) {
			const text = unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
			const start = performance.now();
			expect(plain(text).length).toBeLessThanOrEqual(300);
			const input = { id: "test", config: text, compose: text };
			for (const fn of [convertCasaOS, convertUmbrel, convertRuntipi])
				expect(fn(input)).toHaveProperty("skip");
			// reaches the TOML parser (up to 256 KiB of it) and the compose parser
			expect(
				convertDokploy({ ...input, meta: '{"id":"test"}' }),
			).toHaveProperty("skip");
			expect(
				convertDokploy({ ...input, config: "", meta: text }),
			).toHaveProperty("skip");
			// the same limits for a CapRover file: its size, then its YAML
			expect(
				convertCaprover({ ...input, compose: "captainVersion: 5\n" + text }),
			).toHaveProperty("skip");
			// a plain Compose app: its file (not YAML at this size) skips; a README of any length does not
			expect(convertCompose(input)).toHaveProperty("skip");
			expect(
				convertCompose({
					id: "test",
					config: text,
					compose: "services: {app: {image: acme/app}}",
				}),
			).not.toHaveProperty("skip");
			const app = convertCasaOS({
				id: "notes",
				config: "",
				compose: "services: {notes: {image: notes}}",
			});
			if ("skip" in app) throw Error(app.skip);
			setupsOf([{ ...app, name: text }]);
			splitSetup(text);
			expect(performance.now() - start).toBeLessThan(8000);
		}
	},
);

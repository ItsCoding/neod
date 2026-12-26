// Lets a spec move the server's clock forward. Memory draws facts from a session only after it was quiet for 20 minutes, and
// a spec cannot wait that long. Loaded with `node --import`; how far ahead is read from the file the spec writes
// (`E2E_CLOCK_FILE`, milliseconds). Only `Date.now` moves; Node's timers do not use it.
import { readFileSync } from "node:fs";

const file = process.env.E2E_CLOCK_FILE;
const now = Date.now.bind(Date);
let ahead = 0;
Date.now = () => now() + ahead;

setInterval(() => {
	try {
		ahead = Number(readFileSync(file, "utf8")) || 0;
	} catch {
		// not written yet
	}
}, 200).unref();

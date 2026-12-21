// Checks install/update/keys/ against install/release/trusted-keys.txt (spec 3.6 "The shipped key folder is pinned").
// Usage: node install/release/check-shipped-keys.mts <keys folder> <trusted-keys.txt>
// Fails (exit 1, one line per problem on stderr) when: a file is not a `.pub` key file, a key is not listed with the same id and
// path, a listed file is missing, a key sits in a folder other than the top one or nightly/, or the scope of the list does not
// follow the folder (nightly/ is `nightly`, the top folder is `any`). Used by build.sh, sign.sh and the unit tests.
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parsePublicKey } from "../../apps/server/src/updates/signature.ts";

const [keysDir, listPath] = process.argv.slice(2);
if (!keysDir || !listPath) {
	console.error(
		"usage: check-shipped-keys.mts <keys folder> <trusted-keys.txt>",
	);
	process.exit(2);
}

const problems: string[] = [];
const problem = (text: string): void => {
	problems.push(`check-shipped-keys: ${text}`);
};

const scopeOfPath = (path: string): "any" | "nightly" | null => {
	const parts = path.split("/");
	if (parts.length === 1) return "any";
	if (parts.length === 2 && parts[0] === "nightly") return "nightly";
	return null;
};

interface Listed {
	id: string;
	path: string;
	scope: string;
}
const listed = new Map<string, Listed>();
const listedIds = new Set<string>();
try {
	for (const raw of readFileSync(listPath, "utf8").split("\n")) {
		const line = raw.trim();
		if (line === "" || line.startsWith("#")) continue;
		const fields = line.split(/\s+/);
		const [id, path, scope] = fields;
		if (fields.length !== 3 || !id || !path || !scope) {
			problem("a line of the list is not '<key id> <file> <scope>'");
			continue;
		}
		if (!/^[0-9A-F]{16}$/.test(id))
			problem(
				`the list has a key id that is not 16 upper-case hex characters: ${id}`,
			);
		if (scope !== "any" && scope !== "nightly")
			problem(`the list gives ${path} an unknown scope`);
		if (!path.endsWith(".pub"))
			problem(`the list names a file that is not a .pub file: ${path}`);
		const expected = scopeOfPath(path);
		if (expected === null)
			problem(
				`the list names a key in a folder that may not hold keys: ${path}`,
			);
		else if (expected !== scope)
			problem(
				`the scope of ${path} must be ${expected}, the list says ${scope}`,
			);
		if (listed.has(path)) problem(`the list names ${path} twice`);
		if (listedIds.has(id)) problem(`the list names key id ${id} twice`);
		listed.set(path, { id, path, scope });
		listedIds.add(id);
	}
} catch {
	problem("the list of trusted keys cannot be read");
}

const found: string[] = [];
function walk(dir: string, prefix: string): void {
	for (const name of readdirSync(dir).sort()) {
		const rel = prefix === "" ? name : `${prefix}/${name}`;
		const st = lstatSync(join(dir, name));
		if (st.isDirectory()) walk(join(dir, name), rel);
		else if (st.isFile()) found.push(rel);
		else problem(`${rel} is neither a file nor a folder`);
	}
}
try {
	walk(keysDir, "");
} catch {
	problem("the key folder cannot be read");
}

for (const rel of found) {
	if (!rel.endsWith(".pub")) {
		problem(`${rel} is not a .pub file`);
		continue;
	}
	const scope = scopeOfPath(rel);
	if (scope === null) {
		problem(`${rel} is in a folder that may not hold keys`);
		continue;
	}
	let id: string;
	try {
		id = parsePublicKey(readFileSync(join(keysDir, rel)), rel, scope).id;
	} catch {
		problem(`${rel} is not a valid SLH-DSA public key`);
		continue;
	}
	const entry = listed.get(rel);
	if (!entry) problem(`${rel} (key ${id}) is not in the list of trusted keys`);
	else if (entry.id !== id)
		problem(`${rel} holds key ${id}, the list says ${entry.id}`);
}
for (const path of listed.keys()) {
	if (!found.includes(path))
		problem(`${path} is in the list but missing from the key folder`);
}

if (problems.length > 0) {
	for (const line of problems) console.error(line);
	process.exit(1);
}
console.log(`shipped keys: ${found.length} files match the list`);

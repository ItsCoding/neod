// The file helper for a machine (a VM). The helper itself is the one that runs on the host (helper-main.ts, ops.ts,
// helper.ts, protocol.ts: node: modules only); what is new here is how it gets there. Nothing is installed on the machine:
// every call starts `node -e <bootstrap>` over ssh, sends the helper's four modules on the same standard input, and the
// bootstrap runs them from memory through a module loader hook. After the modules comes the helper's own input, exactly
// as it is on the host: the request line, then the request's body bytes.
//
//   ssh <vm> 'node' '-e' '<BOOTSTRAP>'   <   NEOVM1 <n>\n  <n bytes of JSON: {hooks, modules}>  <request line>\n  <body>
//
// The machine needs a `node`, version 18.19 or newer (`module.register`); node-lookup.ts finds it (the PATH of the ssh command, then
// the login user's own version managers) and the helper is started by its absolute path.
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";

/** The first line of the bytes sent to the bootstrap: the mark, a space, the number of bytes that follow. */
export const VM_MARK = "NEOVM1";
/** The oldest Node that has `module.register` (18.19, 20.6). */
export const MIN_NODE = { major: 18, minor: 19 } as const;
/** The modules of the helper, in the folder of this file. `helper-main` is the entry. */
const MODULES = [
	"protocol",
	"zip",
	"tree",
	"unzip",
	"search",
	"walk",
	"ops",
	"helper",
	"helper-main",
] as const;
const ENTRY = "helper-main.js";
/** The largest payload the bootstrap accepts (the helper's sources are about 50 KiB). */
const MAX_PAYLOAD = 4 * 1024 * 1024;

/**
 * The module loader hooks that serve the helper from memory. Modules have the URLs `neo:///<name>.js`; anything else
 * (`node:fs`, ...) goes to the default loader. A name that was not sent is an error, not a lookup on the machine's disk.
 */
export const LOADER_HOOKS = `
let F;
export const initialize = (d) => { F = d; };
const own = (u) => u.startsWith("neo:///");
export function resolve(s, c, n) {
  const u = own(s) ? s : c.parentURL && own(c.parentURL) && s.startsWith("./") ? new URL(s, c.parentURL).href : null;
  if (u === null) return n(s, c);
  if (!Object.hasOwn(F, new URL(u).pathname.slice(1))) throw new Error("not part of the file helper: " + s);
  return { url: u, shortCircuit: true };
}
export function load(u, c, n) {
  if (!own(u)) return n(u, c);
  return { format: "module", source: F[new URL(u).pathname.slice(1)], shortCircuit: true };
}
`;

/**
 * The program that `node -e` runs. It reads the mark line and the payload from standard input, puts what follows back
 * on standard input for the helper, registers the loader hooks and imports the helper's entry module. No quote and no
 * backslash in it: the remote shell (bash, dash, fish, ...) passes it on as it is.
 */
export const BOOTSTRAP = [
	"const S = process.stdin;",
	// biome-ignore lint/suspicious/noTemplateCurlyInString: the placeholder belongs to the program that is sent
	"const die = (m) => { process.stderr.write(`neo-files: ${m}` + String.fromCharCode(10)); process.exit(2); };",
	"let b = Buffer.alloc(0), n = -1, got = false;",
	"S.on(`end`, () => { if (!got) die(`input ended early`); });",
	"S.on(`data`, function f(c) {",
	"  b = Buffer.concat([b, c]);",
	"  if (n < 0) {",
	"    const i = b.indexOf(10);",
	"    if (i < 0) { if (b.length > 64) die(`bad start`); return; }",
	"    const h = b.subarray(0, i).toString().split(` `);",
	`    if (h[0] !== \`${VM_MARK}\` || !/^[0-9]{1,8}$/.test(h[1] ?? \`\`) || Number(h[1]) > ${MAX_PAYLOAD}) die(\`bad start\`);`,
	"    n = Number(h[1]); b = b.subarray(i + 1);",
	"  }",
	"  if (b.length < n) return;",
	"  got = true; S.off(`data`, f); S.pause();",
	"  const rest = b.subarray(n);",
	"  let p;",
	"  try { p = JSON.parse(b.subarray(0, n).toString()); } catch { die(`bad payload`); }",
	"  if (rest.length > 0) S.unshift(rest);",
	"  const { register } = require(`node:module`);",
	"  register(`data:text/javascript;base64,` + Buffer.from(p.hooks).toString(`base64`), { parentURL: `data:`, data: p.modules });",
	`  import(\`neo:///${ENTRY}\`).catch((e) => die(String(e && e.message || e)));`,
	"});",
].join(" ");

export interface VmHelperPayload {
	/** `NEOVM1 <n>\n` and the n bytes: written to the machine before the request line. */
	prelude: Buffer;
}

let cached: Promise<Buffer> | undefined;

/** The source of one module, as JavaScript: the compiled file next to this one, or (tests, a source checkout) the TypeScript. */
async function sourceOf(name: string): Promise<string> {
	try {
		const js = await readFile(new URL(`./${name}.js`, import.meta.url), "utf8");
		// The source map stays on the host.
		return js.replace(/^\/\/# sourceMappingURL=.*$/m, "");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	const ts = await readFile(new URL(`./${name}.ts`, import.meta.url), "utf8");
	// Node 26 removed the "transform" mode: the helper modules use erasable syntax only, which "strip" handles.
	return stripTypeScriptTypes(ts, { mode: "strip" });
}

/** The bytes that start every call: the mark line and the payload (read once, kept). */
export function vmHelperPrelude(): Promise<Buffer> {
	cached ??= (async () => {
		const modules: Record<string, string> = {};
		for (const name of MODULES) modules[`${name}.js`] = await sourceOf(name);
		const payload = Buffer.from(
			JSON.stringify({ hooks: LOADER_HOOKS, modules }),
			"utf8",
		);
		return Buffer.concat([
			Buffer.from(`${VM_MARK} ${payload.length}\n`, "utf8"),
			payload,
		]);
	})();
	// A failed read is tried again by the next call.
	cached.catch(() => {
		cached = undefined;
	});
	return cached;
}

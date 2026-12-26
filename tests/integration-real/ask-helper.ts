import { ok } from "./helpers.js";

// One request to neo-helper's socket, sent by the neo user as neod sends it: for what the panel refuses before it gets there.

const ASK =
	'const s=require("node:net").connect("/run/neo-helper/helper.sock");let b="";s.on("data",d=>{b+=d;if(b.includes("\\n")){console.log(b.trim());process.exit(0)}});s.write(process.argv[1]+"\\n");setTimeout(()=>process.exit(1),20000)';

export function askHelper(
	op: string,
	args: unknown,
): { ok: boolean; error?: { code: string; message: string } } {
	return JSON.parse(
		ok([
			"runuser",
			"-u",
			"neo",
			"--",
			"/opt/neo/node/bin/node",
			"-e",
			ASK,
			JSON.stringify({ v: 1, id: "test", op, args }),
		]),
	);
}

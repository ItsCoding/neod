// The layout digest of a drive (packages/shared/src/drives.ts: driveLayoutDigest, cyrb128), for the harness: reads one drive of `disk.drives` as JSON on stdin and
// prints the 32 hex digits the page would send as `expect`. A copy of the shared function, because the guest has no TypeScript build of it at hand.
let text = "";
for await (const c of process.stdin) text += c;
const drive = JSON.parse(text);
function hash128(t) {
	let h1 = 1779033703;
	let h2 = 3144134277;
	let h3 = 1013904242;
	let h4 = 2773480762;
	for (let i = 0; i < t.length; i += 1) {
		const k = t.charCodeAt(i);
		h1 = h2 ^ Math.imul(h1 ^ k, 597399067);
		h2 = h3 ^ Math.imul(h2 ^ k, 2869860233);
		h3 = h4 ^ Math.imul(h3 ^ k, 951274213);
		h4 = h1 ^ Math.imul(h4 ^ k, 2716044179);
	}
	h1 = Math.imul(h3 ^ (h1 >>> 18), 597399067);
	h2 = Math.imul(h4 ^ (h2 >>> 22), 2869860233);
	h3 = Math.imul(h1 ^ (h3 >>> 17), 951274213);
	h4 = Math.imul(h2 ^ (h4 >>> 19), 2716044179);
	h1 ^= h2 ^ h3 ^ h4;
	h2 ^= h1;
	h3 ^= h1;
	h4 ^= h1;
	return [h1, h2, h3, h4]
		.map((n) => (n >>> 0).toString(16).padStart(8, "0"))
		.join("");
}
const parts = [...drive.partitions]
	.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
	.map((p) => [p.path, p.start, p.sizeBytes, p.uuid]);
console.log(
	hash128(
		JSON.stringify([
			1,
			drive.id,
			drive.path,
			drive.sizeBytes,
			drive.model,
			drive.vendor,
			drive.serial,
			drive.table,
			drive.tableId ?? null,
			parts,
		]),
	),
);

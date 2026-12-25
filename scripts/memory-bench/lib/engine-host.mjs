// The process an engine runs in; see lib/engine-process.mjs.
const [moduleUrl, dir, dims, options] = process.argv.slice(2);

const answer = async (call, work) => {
	try {
		process.send({ call, result: await work() });
		return true;
	} catch (error) {
		process.send({ call, error: String(error?.stack ?? error) });
		return false;
	}
};

let engine;
const opened = await answer(0, async () => {
	const { openHere } = await import(moduleUrl);
	engine = await openHere(dir, Number(dims), JSON.parse(options));
});
if (!opened) process.disconnect();

process.on("message", async ({ call, method, args }) => {
	await answer(call, () => engine[method](...args));
	if (method === "close") process.disconnect();
});
// The one who opened it is gone.
process.on("disconnect", () => process.exit(0));

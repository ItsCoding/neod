// node old-holders.mjs <mounts.js> <mount point>: what today's busy-share scan (`findHolders` of the installed helper)
// finds at <mount point>, as JSON.
const [module, point] = process.argv.slice(2);
const { findHolders } = await import(module);
process.stdout.write(`${JSON.stringify(await findHolders("/proc", point))}\n`);

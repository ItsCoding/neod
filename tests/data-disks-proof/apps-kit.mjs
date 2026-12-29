// What the Docker and the app data groups share: apps made through neod, and one picture of everything Docker has.

import assert from "node:assert/strict";
import { join } from "node:path";
import { listed, setUp, waitState } from "./enc.mjs";
import { disk, IMAGES, pause, Vm } from "./vm.mjs";

export { listed, setUp, waitState };

/** A machine from the plain or the encrypted image, started, with a data disk `one` that is not set up yet. */
export function machine(
	group,
	name,
	image,
	{ gib = 8, extra = [], ...more } = {},
) {
	const data = { id: "one", file: disk(`${name}-one`, { gib }) };
	const vm = new Vm(name, {
		disks: [
			{
				id: "sys",
				file: disk(`${name}-sys`, { on: join(IMAGES, `${image}.qcow2`) }),
			},
			data,
			...extra,
		],
		...more,
	});
	group.vms.push(vm);
	return { vm, data };
}
export function boot(vm, limitS = 400) {
	vm.start();
	const s = vm.waitSsh(limitS);
	vm.waitNeod();
	return s;
}
export const waitDocker = (vm, limitS = 240) =>
	vm.until("Docker answers", "docker info >/dev/null 2>&1", limitS);

/** A stack of neod's from a compose text, deployed. `place`: where its data goes. */
export function stack(vm, name, compose, { place } = {}) {
	vm.neod("mutate", "stacks.create", {
		opId: "auto",
		name,
		source: { kind: "inline" },
		compose,
		tags: [],
		description: "",
		env: [],
		internal: null,
		publicHostname: null,
		deploy: false,
		...(place ? { dataPlace: place } : {}),
	});
	return deploy(vm, name);
}
export function deploy(vm, name) {
	const { jobId } = vm.neod("mutate", "stacks.deploy", {
		name,
		opId: "auto",
		acknowledge: [],
	});
	const job = vm.neod("job", jobId);
	assert.equal(job.state, "succeeded", JSON.stringify(job));
	return job;
}
export function action(vm, name, what) {
	const r = vm.neod("mutate", "stacks.action", {
		name,
		action: what,
		opId: "auto",
	});
	if (r?.jobId) {
		const job = vm.neod("job", r.jobId);
		assert.equal(job.state, "succeeded", JSON.stringify(job));
	}
}

/** Every container (id, name, image, whether it runs, its volumes) and image, sorted: the same before and after. */
export function picture(vm) {
	const text =
		vm.sh(`docker ps -aq --no-trunc | xargs -r docker inspect --format '{{.Id}} {{.Name}} {{.Image}} {{if .State.Restarting}}restarting{{else}}{{.State.Running}}{{end}}{{range .Mounts}} {{.Name}}{{.Destination}}{{end}}' | sort -k2
docker images -a --no-trunc --format 'image {{.ID}} {{.Repository}}:{{.Tag}}' | sort`);
	// one that falls over all the time is seen in either state
	return text.replace(/^(\S+ \/shaky \S+) \S+/m, "$1 shaky");
}
/** Waits until Docker shows that picture again. */
export function samePicture(vm, want, limitS = 180) {
	const end = Date.now() + limitS * 1000;
	for (;;) {
		let now = "";
		try {
			now = picture(vm);
		} catch (error) {
			now = error.message;
		}
		if (now === want) return;
		if (Date.now() > end)
			assert.equal(
				now,
				want,
				`not the same images and containers after ${limitS} s`,
			);
		pause(3000);
	}
}

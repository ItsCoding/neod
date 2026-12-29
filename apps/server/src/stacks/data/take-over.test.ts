import { renameSync } from "node:fs";
import { stackDataId } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { createStackDataDeleteJob } from "../../jobs/kinds/stack-data-delete.js";
import type { JobImpl } from "../../jobs/service.js";
import { inlineInput, opId, waitFor } from "../test-support.js";
import { APP, APP_COMPOSE, type DataRig, dataRig } from "./rig.js";
import { StackData } from "./service.js";

const DATA = stackDataId("volume", "data");
const VOLUME = `${APP}_data`;

let rig: DataRig;
let data: StackData;
afterEach(async () => {
	await rig?.dispose();
});
async function app() {
	rig = await dataRig();
	data = new StackData({
		moves: rig.moves,
		sizes: async () => ({}),
		system: async () => null,
	});
	rig.h.jobs.register(createStackDataDeleteJob(() => data) as JobImpl<unknown>);
	rig.h.service.dataOfDeleted = (row, o) => data.appDeleted(row, o);
}
const oldOf = (item: string) =>
	rig.moves.store.olds().find((o) => o.item === item);
const remove = async () => {
	const { jobId } = await rig.h.service.delete({
		name: APP,
		confirm: APP,
		removeVolumes: false,
		removeProjectDir: false,
		opId: opId(),
	} as never);
	await rig.h.jobs.ended(jobId);
	await waitFor(() => rig.h.service.store.byName(APP) === null, "deleted");
};

describe("an old copy another app names", () => {
	const reader = async () => {
		await rig.h.service.create(
			inlineInput("reader", {
				compose: `services:\n  a:\n    image: busybox:1.36\n    volumes:\n      - d:/d\nvolumes:\n  d:\n    name: ${VOLUME}\n`,
			}),
		);
		const { jobId } = await rig.h.service.deploy({
			name: "reader",
			opId: opId(),
			acknowledge: [],
		} as never);
		await rig.h.jobs.ended(jobId);
		expect(rig.h.jobs.get(jobId)?.state).toBe("succeeded");
	};

	test("stays on the list of the app it belongs to, and is not deleted while the other one uses it", async () => {
		await app();
		expect((await rig.move())?.state).toBe("succeeded");
		await reader();
		expect(oldOf(DATA)?.stackName).toBe(APP);
		const { jobId } = await data.deleteCopy(oldOf(DATA)?.id ?? "");
		await rig.h.jobs.ended(jobId ?? "");
		expect(rig.h.jobs.get(jobId ?? "")).toMatchObject({
			state: "failed",
			message: expect.stringContaining("in use by"),
		});
	});

	test("of an app that is gone is taken over by the one made again, when its deploy worked", async () => {
		await app();
		expect((await rig.move())?.state).toBe("succeeded");
		const dir = rig.h.service.layoutOf(rig.row()).projectDir;
		await remove();
		renameSync(dir, `${dir}-before`);
		const again = async () => {
			await rig.h.service.create(
				inlineInput(APP, {
					compose: APP_COMPOSE.replace("      - ./files:/srv/files\n", ""),
				}),
			);
		};
		await again();
		const { up } = rig.docker.compose;
		rig.docker.compose.up = async () => {
			throw new Error("it does not come up");
		};
		await expect(rig.deploy()).rejects.toThrow();
		expect(oldOf(DATA)?.volume).toBe(VOLUME);
		rig.docker.compose.up = up;
		await rig.deploy();
		expect(rig.moves.store.olds().some((o) => o.volume === VOLUME)).toBe(false);
	});
});

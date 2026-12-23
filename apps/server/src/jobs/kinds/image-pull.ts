import {
	type BoxId,
	DockerImageRef,
	isLocalImageRef,
	NeoError,
} from "@neo/shared";
import { z } from "zod";
import { Registries } from "../../docker/registries.js";
import { envJobDeps, type StackJobDeps } from "../../stacks/job-deps.js";
import { ValueRedactor } from "../redact.js";
import { defineJob, type JobContext } from "../service.js";
import { boxesOf, JobBox } from "./on-box.js";

export const ImagePullParams = z.object({ ref: DockerImageRef, box: JobBox });
export type ImagePullParams = z.infer<typeof ImagePullParams>;

export const ImageUpdateParams = z.object({
	ref: DockerImageRef,
	redeploy: z.boolean(),
});
export type ImageUpdateParams = z.infer<typeof ImageUpdateParams>;

/**
 * `docker pull` of one reference, with the stored login of its registry when there is one. The password is read from
 * the vault here, in the job process, and reaches Docker only through a config directory of this one call: the job's
 * parameters, log and result never carry it.
 */
async function pull(
	ctx: JobContext<{ ref: string; box?: BoxId | undefined }>,
	deps: StackJobDeps,
	opts: { localIsFine: boolean },
): Promise<{ ref: string; digest: string | null }> {
	// `local/` is a neo namespace: Docker would read it as Docker Hub's, so it is never pulled
	if (isLocalImageRef(ctx.params.ref)) {
		if (!opts.localIsFine)
			throw new NeoError("INVALID", "local images are built, not pulled");
		ctx.step(0, "running");
		ctx.log(`${ctx.params.ref} is a local image: nothing to pull`);
		ctx.step(0, "done");
		return { ref: ctx.params.ref, digest: null };
	}
	const credential = new Registries(
		deps.db,
		deps.secrets,
		deps.clock,
	).credentialFor(ctx.params.ref);
	ctx.step(0, "running");
	ctx.progress(null, `Pulling ${ctx.params.ref}`);
	// another box is not trusted with what it says back: the login sent to it never comes back into the job's log
	const secrets = new ValueRedactor();
	if (credential)
		secrets.learn([
			credential.password,
			Buffer.from(`${credential.username}:${credential.password}`).toString(
				"base64",
			),
		]);
	const box = ctx.params.box;
	const docker =
		box && box !== "local" ? ctx.host.dockers.on(box) : ctx.host.docker;
	let result: { digest: string | null };
	try {
		result = await docker.pullImage(ctx.params.ref, {
			...(credential
				? {
						auth: {
							host: credential.host,
							username: credential.username,
							password: credential.password,
						},
					}
				: {}),
			onLine: (line) => ctx.log(secrets.apply(line)),
			signal: ctx.signal,
		});
	} catch (error) {
		if (error instanceof NeoError)
			throw new NeoError(error.code, secrets.apply(error.message));
		throw error;
	}
	ctx.step(0, "done");
	return { ref: ctx.params.ref, digest: result.digest };
}

export function createImagePullJob(getDeps: () => StackJobDeps) {
	return defineJob({
		kind: "image.pull",
		params: ImagePullParams,
		steps: () => ["Pull"],
		target: (p) => p.ref,
		boxes: (p) => boxesOf(p),
		run: (ctx) => pull(ctx, getDeps(), { localIsFine: false }),
	});
}

export function createImageUpdateJob(getDeps: () => StackJobDeps) {
	return defineJob({
		kind: "image.update",
		params: ImageUpdateParams,
		steps: (p) => (p.redeploy ? ["Pull", "Redeploy"] : ["Pull"]),
		target: (p) => p.ref,
		async run(ctx) {
			const out = await pull(ctx, getDeps(), { localIsFine: true });
			// The stacks are deployed by the server when this job has succeeded (it owns the deploy engine).
			if (ctx.params.redeploy) {
				ctx.step(1, "running");
				ctx.log("the stacks that run this image are deployed next");
				ctx.step(1, "done");
			}
			return out;
		},
	});
}

export const imagePullJob = createImagePullJob(() => envJobDeps());
export const imageUpdateJob = createImageUpdateJob(() => envJobDeps());

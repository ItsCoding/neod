import { ContainerId, ImageId } from "@neo/shared/docker";
import { NeoError } from "@neo/shared/errors";
import type { ImageBuildSpec } from "../ports.js";

// Validation of every identifier that reaches a `docker` argv (D1). The real adapter checks before exec; the mock
// checks the same way so the contract suite holds for both.

/** A container id as `docker ps` prints it. Names are refused: they may start with a dash and have no fixed shape. */
export function assertDockerId(value: string): string {
	if (!ContainerId.safeParse(value).success)
		throw new NeoError("INVALID", "not a valid container id");
	return value;
}

/** An image id (`sha256:<hex>` or bare hex). */
export function assertImageId(value: string): string {
	if (!ImageId.safeParse(value).success)
		throw new NeoError("INVALID", "not a valid image id");
	return value;
}

/** A volume or network name; longer than neo's own `VolumeName` because compose prefixes the project name. */
export function assertDockerName(value: string, what = "name"): string {
	if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(value))
		throw new NeoError("INVALID", `not a valid ${what}`);
	return value;
}

/**
 * A tag of an image project: `local/<name>:<tag>`. The name follows Docker's path-component rule in lower case, the tag
 * is Docker's tag grammar. `local/` is a neo namespace: it has no registry host, and a reference without one is a Docker
 * Hub name, so these are the only tags `buildImage`, `tagImage` and `removeImageTag` accept.
 */
export const LOCAL_IMAGE_TAG =
	/^local\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*:[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;

export function assertLocalImageTag(value: string): string {
	if (!LOCAL_IMAGE_TAG.test(value))
		throw new NeoError(
			"INVALID",
			"only local/<name>:<tag> images can be built and tagged",
		);
	return value;
}

const LABEL_KEY = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const BUILD_ARG_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/**
 * Checks what a build is asked to do before anything runs: the real adapter and the mock share it. The context is an
 * absolute path, the Dockerfile a normalised relative path inside it, every tag a `local/` tag and the build arguments
 * plain `NAME=value` pairs without NUL or line breaks.
 */
export function assertBuildSpec(spec: ImageBuildSpec): void {
	if (
		!spec.context.startsWith("/") ||
		/[\0\n\r]/.test(spec.context) ||
		spec.context.split("/").includes("..")
	)
		throw new NeoError("INVALID", "the build context must be an absolute path");
	const parts = spec.dockerfile.split("/");
	if (
		spec.dockerfile === "" ||
		spec.dockerfile.length > 4096 ||
		/[\0\n\r]/.test(spec.dockerfile) ||
		spec.dockerfile.startsWith("/") ||
		parts.some((p) => p === "" || p === "." || p === "..")
	)
		throw new NeoError(
			"INVALID",
			"the Dockerfile must be a path inside the build context",
		);
	if (spec.tags.length === 0 || spec.tags.length > 8)
		throw new NeoError("INVALID", "a build needs between 1 and 8 tags");
	for (const tag of spec.tags) assertLocalImageTag(tag);
	for (const [key, value] of Object.entries(spec.buildArgs)) {
		if (!BUILD_ARG_NAME.test(key))
			throw new NeoError("INVALID", "a build argument name is not valid");
		if (/[\0\n\r]/.test(value))
			throw new NeoError("INVALID", `the value of ${key} is not valid`);
	}
	for (const [key, value] of Object.entries(spec.labels ?? {})) {
		if (!LABEL_KEY.test(key))
			throw new NeoError("INVALID", "a label name is not valid");
		if (/[\0\n\r]/.test(value))
			throw new NeoError(
				"INVALID",
				`the value of the label ${key} is not valid`,
			);
	}
}

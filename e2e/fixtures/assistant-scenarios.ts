import { computerCall, type FakeTurn } from "./assistant.ts";

// Scripts for the fake model. A script is the queue of what the model answers, one entry per request of the run.

const text = (value: string): FakeTurn => ({
	content: [{ type: "text", text: value }],
});
const call = (
	name: string,
	input: Record<string, unknown>,
	say?: string,
): FakeTurn => ({
	content: [
		...(say ? [{ type: "text" as const, text: say }] : []),
		{ type: "tool_use", name, input },
	],
});
const screen = (
	action: string,
	input: Record<string, unknown> = {},
	say?: string,
): FakeTurn => ({
	content: [
		...(say ? [{ type: "text" as const, text: say }] : []),
		computerCall(action, input),
	],
});

export const scripts = { text, call, screen };

export const DEBIAN_ISO = "debian-13.1.0-amd64-netinst.iso";
export const NEW_MACHINE = "debian-test";

/**
 * "Install Debian 13 on a new machine": look at the images, create the machine from the ISO (the ISO is attached by the create),
 * start it, look at the installer, click and type through the first screens, check an existing Debian machine (a machine this
 * chat did not create, so Normal asks), and report.
 */
export function debianInstall(): FakeTurn[] {
	return [
		call("iso_list", {}, "I will look at the images first."),
		call("machine_create", {
			name: NEW_MACHINE,
			preset: "linux",
			source: { kind: "iso", image: { pool: "neo-iso", volume: DEBIAN_ISO } },
			vcpus: 2,
			memoryMiB: 2048,
			diskGiB: 20,
			diskBus: "virtio",
			network: { kind: "nat" },
			startAfter: false,
		}),
		call("machine_power", { name: NEW_MACHINE, action: "start" }),
		call("machine_use", { machine: NEW_MACHINE }),
		screen("screenshot", {}, "The installer should be up."),
		screen("left_click", { coordinate: [400, 300] }, "Choose the installer."),
		screen("type", { text: "debian" }),
		screen("key", { text: "Return" }),
		call("machine_wait", {
			machine: NEW_MACHINE,
			until: "screen_stable",
			seconds: 1,
		}),
		screen("screenshot"),
		call(
			"machine_exec",
			{ machine: "dev-debian-01", command: "cat /etc/os-release" },
			"For comparison, the Debian you already run.",
		),
		text(
			`The machine ${NEW_MACHINE} was created from ${DEBIAN_ISO}, started and walked through the first installer screens. dev-debian-01 runs Debian 13 (trixie).`,
		),
	];
}

// ---- stack files and image projects (stack-files spec 3.8) ----

// The calls below spell out every field that has a default (`liveData: false`, ...): the server stores the input as its schema parsed
// it, defaults included, and the fake API refuses a history in which a block of the model's answer came back changed.

/** The image project and the stack of the file scenarios. */
export const IMAGE_PROJECT = "hello";
export const FILES_STACK = "web";
/** The line the Dockerfile edit adds. */
export const DOCKERFILE_EDIT = "RUN echo built by the assistant";

/**
 * "Edit the Dockerfile of hello, build it": read the Dockerfile (a read: no card), change it (a card with the diff), start the
 * build (a card). The deploy is a second message: the job id of the build is only known once the build exists.
 */
export function dockerfileEditAndBuild(): FakeTurn[] {
	const scope = { imageProject: IMAGE_PROJECT };
	return [
		call(
			"files_read",
			{ scope, path: "Dockerfile", offset: 1, limit: 2000 },
			"I will look at the Dockerfile.",
		),
		call("files_edit", {
			scope,
			path: "Dockerfile",
			oldString: "COPY msg.txt /msg.txt",
			newString: `COPY msg.txt /msg.txt\n${DOCKERFILE_EDIT}`,
			replaceAll: false,
			liveData: false,
		}),
		call("image_build", { name: IMAGE_PROJECT }),
		text("The build is queued."),
	];
}

/** The second message: look at the build job, then deploy the stack with the existing tool. */
export function deployAfterBuild(jobId: string): FakeTurn[] {
	return [
		call("job_get", { id: jobId }, "Let me check the build."),
		call("stack_deploy", { name: FILES_STACK }),
		text(`Deployed ${FILES_STACK} with the new image.`),
	];
}

/** Normal level: write and edit a file (they run), then delete it (always asks). */
export function writeEditDelete(): FakeTurn[] {
	const scope = { imageProject: IMAGE_PROJECT };
	return [
		call("files_write", {
			scope,
			path: "notes.txt",
			content: "one\ntwo\n",
			liveData: false,
		}),
		call("files_edit", {
			scope,
			path: "notes.txt",
			oldString: "two",
			newString: "three",
			replaceAll: false,
			liveData: false,
		}),
		call("files_delete", {
			scope,
			paths: ["notes.txt"],
			recursive: false,
			liveData: false,
		}),
		text("Left the notes alone."),
	];
}

/** An attempt to write the stack's compose file with the file tool, which the stack_update tool owns. */
export function composeWrite(): FakeTurn[] {
	return [
		call("files_write", {
			scope: { stack: FILES_STACK },
			path: "compose.yaml",
			content: "services: {}\n",
			liveData: false,
		}),
		text("The compose file is not mine to change with a file tool."),
	];
}

// ---- the app builder (assistant-app-builder spec) ----

/** The app of the app builder scenario and the names that follow from it. */
export const APP_NAME = "todo";
export const APP_DEV_STACK = `${APP_NAME}-dev`;
export const APP_DEV_CONTAINER = `${APP_DEV_STACK}-dev-1`;

/**
 * "Build a to-do app": create the app from the fullstack template (a card), run its tests in the dev container (the dev container
 * of an app needs no card), release it (a card).
 */
export function appBuild(): FakeTurn[] {
	return [
		call(
			"app_create",
			{ name: APP_NAME, template: "fullstack" },
			"I will start from the full-stack template.",
		),
		call("container_exec", {
			container: APP_DEV_CONTAINER,
			command: "npm test",
			timeoutSec: 120,
		}),
		call("app_release", { name: APP_NAME, message: "first version" }),
		text(`${APP_NAME} is live.`),
	];
}

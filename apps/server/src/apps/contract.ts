import { z } from "zod";

// What the app builder fixes (docs/superpowers/specs/2026-12-12-assistant-app-builder-design.md, sections 1 and 2). Nothing
// here reaches a service: the job that builds an image project and the app service both read it.

/** Label of every container of an app (`dev.neo.app=<name>`) and of its role (`dev` or `prod`). */
export const APP_LABEL = "dev.neo.app";
export const APP_ROLE_LABEL = "dev.neo.app.role";

/**
 * An app's name is the name of its image project and of its prod stack, and `<name>-dev` is the dev stack: a stack name
 * (2 to 40 characters, lower case, digits and inner dashes) that leaves room for the suffix.
 */
export const AppName = z
	.string()
	.min(2)
	.max(36)
	.regex(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/);
export type AppName = z.infer<typeof AppName>;

export const devStackName = (app: string): string => `${app}-dev`;

/** The name Compose gives the dev container: `<project>-<service>-<index>` of the stack `<name>-dev`, service `dev`. */
export const devContainerNameOf = (app: string): string =>
	`${devStackName(app)}-dev-1`;

/** The port the dev server listens on, and the port of the production image. */
export const DEV_PORT = 5173;
export const PROD_PORT = 3000;

/** The idle stop: a sweep every 5 minutes stops the dev stack of an app nothing has touched for 30 minutes. */
export const IDLE_EVERY_MS = 300_000;
export const IDLE_MS = 1_800_000;

/** Offload: a sweep once a day; the builds an offloaded app keeps (more if a stack uses them); the folder on the share. */
export const OFFLOAD_EVERY_MS = 24 * 60 * 60 * 1000;
export const OFFLOAD_KEEP_BUILDS = 3;
export const OFFLOAD_FOLDER = "neo-apps";

/**
 * Top-level names of an app's folder that no snapshot keeps: installed packages (a volume in the dev stack, the folder on the
 * host stays empty), build output, and the data of a run in the folder.
 */
export const APP_SNAPSHOT_EXCLUDES: readonly string[] = [
	"node_modules",
	"dist",
	"data",
];

/**
 * The network of an app's dev container (`neo-app-<name>`), made by neo and removed with the dev stack. It is not `neo-proxy`: the
 * dev container, where the Assistant runs commands without a card, shares no network with a published service. The gateway
 * (a host process) reaches the preview at a fixed address on it. The label says whose it is.
 */
export const appNetworkName = (app: string): string => `neo-app-${app}`;
export const APP_NETWORK_LABEL = "dev.neo.app.network";

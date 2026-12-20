import { NeoError } from "@neo/shared";
import {
	APP_LABEL,
	APP_ROLE_LABEL,
	AppName,
	appNetworkName,
	DEV_PORT,
	PROD_PORT,
} from "./contract.js";

// The compose files of an app's two stacks (spec section 2). Pure: the text only, written into an inline stack. The owner may edit
// either stack like any other; `app_create` never overwrites an edited one.

const DEV_IMAGE = "node:26-alpine";

/** A string as a YAML double-quoted scalar (JSON is valid YAML): a folder with a space or a colon stays one value. */
const quote = (text: string): string => JSON.stringify(text);

const id = (value: number, what: string): number => {
	if (!Number.isInteger(value) || value < 0 || value > 2 ** 31)
		throw new NeoError("INVALID", `${what} is not a valid number`);
	return value;
};

/** What the dev container may use: it runs the Assistant's commands without a card, on the host that also runs the NAS and neo. */
export const DEV_LIMITS = { memory: "2g", cpus: 2, pids: 512 } as const;
/** What the production container may use (the owner may edit the prod stack). */
export const PROD_LIMITS = { memory: "1g", pids: 512 } as const;

const IPV4 =
	/^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;

/**
 * What the dev container runs: the packages, then the dev server; when the dev server ends (or `npm install` fails, or the blank
 * template has nothing to serve yet) the container stays up, so `container_exec` can scaffold or repair in it. `exec` makes `tail`
 * the main process, which `init` then forwards the stop signal to.
 */
export const DEV_COMMAND = `npm install && npm run dev -- --host 0.0.0.0 --port ${DEV_PORT}; echo 'the dev server is not running; the container stays up so that container_exec can fix the app'; exec tail -f /dev/null`;

/**
 * The dev stack `<name>-dev`: Node 26 with the app folder bind-mounted at `/app`, `node_modules` and the npm cache in named
 * volumes (the host folder stays free of them), `npm install` then the dev server on 0.0.0.0:5173.
 *
 * Docker makes a new named volume owned by root, and the dev server runs as neo (`uid:gid`, so the files it writes in the app
 * folder are neo's): the one-shot service `init` hands both volumes to that user first (it has no network), and `dev` starts when
 * it has finished. The only host path in the file is the app folder, which is the one bind mount the owner acknowledges
 * (`apps/server/src/apps/service.ts`).
 *
 * `dev` is on the network `neo-app-<name>` that neo made (external here, with the fixed address `previewIp`), not on `neo-proxy`:
 * only the gateway, a host process, reaches it. It has memory, CPU and pids limits and `init: true`, so that a command that is
 * killed at its timeout does not leave processes behind and zombies are reaped.
 */
export function devCompose(
	name: string,
	folder: string,
	uid: number,
	gid: number,
	previewIp: string,
): string {
	AppName.parse(name);
	if (!folder.startsWith("/") || /[\0\n\r]/.test(folder))
		throw new NeoError("INVALID", "the app folder must be an absolute path");
	if (!IPV4.test(previewIp))
		throw new NeoError("INVALID", "the preview address is not an IPv4 address");
	const owner = `${id(uid, "the user id")}:${id(gid, "the group id")}`;
	return `services:
  init:
    image: ${DEV_IMAGE}
    user: "0:0"
    network_mode: none
    command: ["chown", "-R", ${quote(owner)}, "/app/node_modules", "/npm-cache"]
    volumes:
      - node_modules:/app/node_modules
      - npm-cache:/npm-cache
    restart: "no"
  dev:
    image: ${DEV_IMAGE}
    user: ${quote(owner)}
    init: true
    working_dir: /app
    command: ["sh", "-c", ${quote(DEV_COMMAND)}]
    environment:
      HOME: /tmp
      npm_config_cache: /npm-cache
    volumes:
      - ${quote(`${folder}:/app`)}
      - node_modules:/app/node_modules
      - npm-cache:/npm-cache
    networks:
      preview:
        ipv4_address: ${previewIp}
    mem_limit: ${DEV_LIMITS.memory}
    cpus: ${DEV_LIMITS.cpus}
    pids_limit: ${DEV_LIMITS.pids}
    depends_on:
      init:
        condition: service_completed_successfully
    restart: unless-stopped
    labels:
      ${APP_LABEL}: ${quote(name)}
      ${APP_ROLE_LABEL}: dev
networks:
  preview:
    external: true
    name: ${appNetworkName(name)}
volumes:
  node_modules: {}
  npm-cache: {}
`;
}

/**
 * The prod stack `<name>`: the image `local/<name>:latest` (built by `app_release`), port 3000, data in the volume `data`,
 * a health check on `/health`.
 */
export function prodCompose(name: string): string {
	AppName.parse(name);
	return `services:
  app:
    image: local/${name}:latest
    pull_policy: never
    environment:
      PORT: "${PROD_PORT}"
    volumes:
      - data:/data
    healthcheck:
      test: ["CMD-SHELL", "wget -q -O /dev/null http://127.0.0.1:${PROD_PORT}/health || exit 1"]
      interval: 10s
      timeout: 3s
      retries: 6
      start_period: 5s
    mem_limit: ${PROD_LIMITS.memory}
    pids_limit: ${PROD_LIMITS.pids}
    restart: unless-stopped
    labels:
      ${APP_LABEL}: ${quote(name)}
      ${APP_ROLE_LABEL}: prod
volumes:
  data: {}
`;
}

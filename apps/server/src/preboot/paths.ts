// The fixed paths of the preboot disk encryption: the same names as install/preboot/lib.sh. No imports at all: this file is copied
// into the unlock environment's image (apps/server/src/preboot/imports.test.ts keeps the set of files import-clean).

/** The config of an encrypted host, inside the encrypted root. */
export const PB_CONF = "/etc/neo/preboot.conf";
/** The inputs of the unlock environment (authorized_keys, net.env, the recovery key folder), root-only. */
export const PB_DIR = "/etc/neo/preboot";
/** Run-time files of the unlock environment (tmpfs; the initramfs' /run moves into the real root). */
export const PB_RUN = "/run/neo-preboot";
/** Status files on the root (check.json, inputs.sha256). */
export const PB_STATE = "/var/lib/neo-preboot";
export const PB_MAPPER = "neo-root";
export const PB_MAPPER_DEVICE = `/dev/mapper/${PB_MAPPER}`;
export const PB_SSH_PORT = 2222;
/** Relative to the ESP. */
export const PB_ESP_JOURNAL = "EFI/neod/inplace.json";

/** Inside the initramfs. */
export const PB_IMAGE_DIR = "/neo-preboot";
export const PB_OPEN_SOCKET = `${PB_RUN}/open.sock`;
export const PB_ATTEMPTS_FILE = `${PB_RUN}/attempts`;
export const PB_OPENED_FILE = `${PB_RUN}/opened`;
/** O9, in place only: the password while the background encryption pass runs (tmpfs, 0600). */
export const PB_RESUME_KEY = `${PB_RUN}/resume.key`;
export const PB_REENCRYPT_FILE = `${PB_RUN}/reencrypt.json`;
/** In place only: `set-password` when the boot script found a plain partition that waits for its encryption (written by inplace-boot.sh). */
export const PB_MODE_FILE = `${PB_RUN}/mode`;
/** In place only: the script of the encryption's first step, inside the image. It reads the password on stdin. */
export const PB_INPLACE_SCRIPT = `${PB_IMAGE_DIR}/inplace-boot.sh`;
/** In place only: `sha256:<hex>` of the one-time code of the encryption request, written next to the mode file by inplace-boot.sh (root-only; at 80 bits it is no use offline, but treat it like a secret: it is not printed by any command and not for pasting). */
export const PB_CODE_HASH_FILE = `${PB_RUN}/code.hash`;

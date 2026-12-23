// A compose file with a recognisable password wherever a stack file can hold one, and the check that nothing says it.
import { createHash } from "node:crypto";

/** Written into the file. */
export const PLANTED = "Zq7plantedPw93xk";
/** The value of the stack's secret variable `DB`. */
export const VARIABLE = "Yt5variableSc28mn";

export const PLANTED_COMPOSE = `services:
  web:
    image: busybox:1.36
    command: ["sleep", "3600", "--password=${PLANTED}"]
    environment:
      DB_PASSWORD: ${PLANTED}
      OTHER_PASSWORD: \${DB}
    labels:
      - com.example.password=${PLANTED}
    logging:
      driver: loki
      options:
        loki-url: http://logger:${PLANTED}@192.168.1.9:3100/loki/api/v1/push?token=${PLANTED}
        splunk-token: ${PLANTED}
    deploy:
      resources:
        reservations:
          devices:
            - driver: nvidia
              capabilities: [gpu]
              options: { password: ${PLANTED} }
    gpus:
      - driver: nvidia
        options: { token: ${PLANTED} }
    volumes:
      - share:/share
      - flow:/flow
      - nfs:/nfs
      - plugin:/plugin
      - other:/other
      - /opt/tapes/\${DB}:/data
    networks: [lan]
  sender:
    image: busybox:1.36
    build:
      context: https://builder:${PLANTED}@example.com/repo.git
      args:
        NPM_TOKEN: ${PLANTED}
    logging:
      driver: splunk
      options:
        splunk-url: https://192.168.1.9:8088/services/collector/${PLANTED}
volumes:
  share:
    driver_opts:
      type: cifs
      o: addr=192.168.1.9,username=user,password=${PLANTED},vers=3.0
      device: //user:${PLANTED}@192.168.1.9/share
  flow: { driver_opts: { type: cifs, o: "addr=192.168.1.9,pass=${PLANTED},,${PLANTED}", device: //192.168.1.9/flow } }
  nfs:
    driver_opts:
      type: nfs
      o: addr=192.168.1.9,password=\${DB}
      device: ":/export"
  plugin:
    driver: rclone
    driver_opts:
      password: ${PLANTED}
      url: https://user:${PLANTED}@example.com/${PLANTED}
  other:
    driver_opts:
      type: overlay
      o: password=/${PLANTED},lowerdir=/opt/lower
      device: overlay
networks:
  lan:
    driver: macvlan
    driver_opts:
      parent: eth0
      com.example.password: ${PLANTED}
    ipam:
      driver: custom
      options: { password: ${PLANTED} }
      config:
        - subnet: 10.9.0.0/24
`;

/**
 * The names of what `text` says of the passwords: one of them, or the start of its plain SHA-256. Empty when it says
 * nothing.
 */
export function leaks(text: string, ...more: string[]): string[] {
	return [PLANTED, VARIABLE, ...more].flatMap((secret, i) => {
		const hash = createHash("sha256").update(secret).digest("hex").slice(0, 8);
		return [
			...(text.includes(secret) ? [`password ${i}`] : []),
			...(text.includes(hash) ? [`hash ${i}`] : []),
		];
	});
}

/** What the LAN module of the server needs from the host: the kernel's ARP and route tables, the interfaces, and plain UDP. */
export interface LanInterface {
	name: string;
	address: string;
	prefix: number;
	mac: string;
}

export interface LanDriver {
	/** The text of /proc/net/arp. */
	readArp(): Promise<string>;
	/** The text of /proc/net/route. */
	readRoutes(): Promise<string>;
	/** IPv4 addresses of the interfaces (os.networkInterfaces()), loopback excluded. */
	interfaces(): LanInterface[];
	/** One datagram from the local address `from`; `broadcast` sets SO_BROADCAST. The socket is closed after the send. */
	sendUdp(o: {
		from: string;
		to: string;
		port: number;
		payload: Uint8Array;
		broadcast: boolean;
	}): Promise<void>;
	/** One request to `to:port` from an ephemeral port; the first answer from that address, or null after `timeoutMs`. */
	query(o: {
		to: string;
		port: number;
		payload: Uint8Array;
		timeoutMs: number;
	}): Promise<Uint8Array | null>;
}

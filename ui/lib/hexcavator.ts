import type { Address, Hex } from "viem";
import { keccak256 } from "viem";

/**
 * Hexcavator digs for a salt that gives a nicer address. The link says what the address depends on, after
 * the "#", which isn't sent to its server: the factory and the init code's hash, or (CREATE3) your account.
 * Undefined while that isn't known.
 */
export function hexcavatorUrl(d: { method: "create2"; factory: Address; initcode?: Hex } | { method: "create3"; account?: Address }): string | undefined {
	const params = d.method === "create3" ? d.account && `create3=${d.account}` : d.initcode && `create2=${d.factory}&hash=${keccak256(d.initcode)}`;
	return params && `https://raffy.xyz/hexcavator/#${params}`;
}

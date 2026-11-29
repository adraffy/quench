// Primary ENS names for addresses, from the server (src/ens.ts), shared across the page.

import { useEffect, useState } from "react";
import type { Address } from "viem";
import type { PrimaryName } from "../api.ts";
import { api } from "../api.ts";

const cache = new Map<string, Promise<string | null>>();

function primaryName(address: Address): Promise<string | null> {
	const key = address.toLowerCase();
	let p = cache.get(key);
	if (!p) {
		p = api<PrimaryName>(`/api/ens/name?address=${address}`).then(
			(r) => r.name,
			() => null,
		);
		cache.set(key, p);
	}
	return p;
}

/** The address's primary name, once known (null: none, or not looked up yet). */
export function usePrimaryName(address: Address | undefined): string | null {
	const [name, setName] = useState<{ address: string; name: string | null }>();
	useEffect(() => {
		if (!address) return;
		let live = true;
		void primaryName(address).then((n) => live && setName({ address: address.toLowerCase(), name: n }));
		return () => {
			live = false;
		};
	}, [address]);
	return address && name?.address === address.toLowerCase() ? name.name : null;
}

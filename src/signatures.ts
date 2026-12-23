// What a selector or topic nobody here knows might be, from public signature databases: Sourcify's (which
// has 4byte.directory's entries, and marks the junk ones made to collide), else 4byte.directory itself.
// Only the selector or topic is sent.

import type { Hex } from "viem";
import { toEventSelector, toFunctionSelector } from "viem";

export type OnlineSignatures = {
	/** most likely first; empty when it isn't known */
	signatures: string[];
	/** where they came from */
	source: string;
};

async function getJSON(url: string): Promise<unknown> {
	const res = await fetch(url, { signal: AbortSignal.timeout(5000), headers: { accept: "application/json" } });
	if (!res.ok) throw new Error(`HTTP ${res.status}`);
	return res.json();
}

type SourcifyResult = { result?: Record<"function" | "event", Record<string, { name: string; filtered?: boolean; hasVerifiedContract?: boolean }[] | null>> };

function sources(hex: Hex, topic: boolean): { name: string; fetch(): Promise<string[]> }[] {
	// tests answer for Sourcify here
	const local = process.env.QUENCH_SIGNATURES_API;
	const sourcify = {
		name: "Sourcify",
		async fetch() {
			const kind = topic ? "event" : "function";
			const j = (await getJSON(`${local ?? "https://api.4byte.sourcify.dev"}/signature-database/v1/lookup?${kind}=${hex}&filter=true`)) as SourcifyResult;
			const found = (j.result?.[kind]?.[hex] ?? []).filter((x) => !x.filtered);
			return found.sort((a, b) => Number(!!b.hasVerifiedContract) - Number(!!a.hasVerifiedContract)).map((x) => x.name);
		},
	};
	if (local) return [sourcify];
	return [sourcify, {
		name: "4byte.directory",
		async fetch() {
			const j = (await getJSON(`https://www.4byte.directory/api/v1/${topic ? "event-signatures" : "signatures"}/?hex_signature=${hex}`)) as { results?: { id: number; text_signature: string }[] };
			// the first one registered is most often the real one
			return (j.results ?? []).sort((a, b) => a.id - b.id).map((x) => x.text_signature);
		},
	}];
}

const known = new Map<Hex, OnlineSignatures>();

/** Signatures that hash to `hex`: a selector (functions and errors) or an event topic. Throws when no database answers. */
export async function lookupSignatures(hex: Hex): Promise<OnlineSignatures> {
	if (!/^0x([0-9a-f]{8}|[0-9a-f]{64})$/.test(hex)) throw new Error("not a selector or a topic");
	const hit = known.get(hex);
	if (hit) return hit;
	const topic = hex.length === 66;
	const hash = (s: string) => {
		try {
			return topic ? toEventSelector(s) : toFunctionSelector(s);
		} catch {
			return undefined;
		}
	};
	const errors: string[] = [];
	for (const s of sources(hex, topic)) {
		try {
			// a database can say anything: keep what does hash to it
			const found = { signatures: [...new Set(await s.fetch())].filter((x) => hash(x) === hex).slice(0, 5), source: s.name };
			known.set(hex, found);
			return found;
		} catch (err) {
			errors.push(`${s.name}: ${(err as Error).message}`);
		}
	}
	throw new Error(errors.join("; "));
}

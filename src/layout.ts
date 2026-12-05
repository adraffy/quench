// Before upgrading a proxy: does the new implementation read the proxy's storage the way the old one
// wrote it? Every variable of the old layout (gaps aside) must still be at the same slot and offset,
// with a type stored the same way. New variables can go after the old ones, into a gap, or into a
// slot's unused bytes; a struct in a mapping or a dynamic array can gain fields at its end.

import type { Address } from "viem";
import type { Contract } from "./artifacts.ts";
import type { Context } from "./deploy.ts";
import { sameCode } from "./link.ts";
import type { SolcLayout } from "./storage.ts";
import { solcLayout } from "./storage.ts";
import type { StoredDeployment } from "./store.ts";

export type LayoutCheck = {
	/** variables the new code would read wrong: moved, removed, or stored differently */
	errors: string[];
	/** renamed variables, which read fine */
	warnings: string[];
};

/** OpenZeppelin's convention for space kept free for later variables (`uint256[50] private __gap`). */
const isGap = (name: string) => name.startsWith("__gap");

/** address, address payable, and contract and interface types all hold an address in 20 bytes */
const sameValue = (a: string, b: string) => {
	const norm = (l: string) => (/^(address( payable)?|contract .+)$/.test(l) ? "address" : l);
	return norm(a) === norm(b);
};

const where = (v: { slot: string; offset: number }) => `slot ${v.slot}${v.offset ? `, offset ${v.offset}` : ""}`;

/** What reading `old`'s storage with `next`'s layout would get wrong. */
export function compareLayouts(old: SolcLayout, next: SolcLayout): LayoutCheck {
	const errors: string[] = [];
	const warnings: string[] = [];
	const label = (l: SolcLayout, id: string) => l.types[id]?.label ?? id;
	for (const v of old.storage) {
		if (isGap(v.label)) continue;
		const n = next.storage.find((x) => x.slot === v.slot && x.offset === v.offset);
		// another variable in its place, and it's elsewhere: moved, not renamed
		const moved = next.storage.find((x) => x.label === v.label && x !== n);
		if (!n || isGap(n.label) || (n.label !== v.label && moved)) {
			errors.push(moved ? `${v.label} moved from ${where(v)} to ${where(moved)}` : `${v.label} (${label(old, v.type)}, ${where(v)}) was removed`);
			continue;
		}
		const why = incompatible(old, v.type, next, n.type, false);
		if (why) errors.push(`${v.label} (${where(v)}) changed from ${label(old, v.type)} to ${label(next, n.type)}${typeof why === "string" ? `: ${why}` : ""}`);
		else if (n.label !== v.label) warnings.push(`${v.label} (${where(v)}) is called ${n.label} now`);
	}
	return { errors, warnings };
}

/**
 * Why a value of type `oid` (in `o`) can't be read as type `nid` (in `n`): a reason, `true` when the
 * types just differ, or false when they're stored alike. `grow`: a struct may gain fields at its end
 * (it's a mapping's value or a dynamic array's item, so nothing comes after it).
 */
function incompatible(o: SolcLayout, oid: string, n: SolcLayout, nid: string, grow: boolean): string | boolean {
	const a = o.types[oid];
	const b = n.types[nid];
	if (!a || !b) return oid !== nid;
	if (a.encoding !== b.encoding) return "it's stored differently";
	switch (a.encoding) {
		case "bytes":
			return false; // string and bytes are stored alike
		case "mapping": {
			const ka = o.types[a.key ?? ""]?.label ?? "";
			const kb = n.types[b.key ?? ""]?.label ?? "";
			if (!sameValue(ka, kb)) return `its key changed from ${ka} to ${kb}`;
			return incompatible(o, a.value ?? "", n, b.value ?? "", true);
		}
		case "dynamic_array":
			return incompatible(o, a.base ?? "", n, b.base ?? "", true);
		case "inplace": {
			if (a.members) {
				if (!b.members) return true;
				if (!grow && a.numberOfBytes !== b.numberOfBytes) return "the struct's size changed";
				for (const [i, m] of a.members.entries()) {
					const nm = b.members[i];
					if (!nm) return `the struct lost its field ${m.label}`;
					if (nm.slot !== m.slot || nm.offset !== m.offset) return `the struct's field ${m.label} moved`;
					const why = incompatible(o, m.type, n, nm.type, false);
					if (why) return `the struct's field ${m.label} changed${typeof why === "string" ? `: ${why}` : ""}`;
				}
				return false;
			}
			if (a.base) {
				if (!b.base) return true;
				if (a.numberOfBytes !== b.numberOfBytes) return "the array's length changed";
				return incompatible(o, a.base, n, b.base, false);
			}
			if (b.members || b.base || a.numberOfBytes !== b.numberOfBytes) return true;
			// an enum can gain members (the names aren't in the layout)
			if (a.label.startsWith("enum ") && b.label.startsWith("enum ")) return false;
			return !sameValue(a.label, b.label);
		}
	}
	return true;
}

/**
 * The layout the proxy's storage follows now: the one recorded with it, else (a record from before
 * quench kept layouts, or a proxy upgraded some other way) its implementation's in this build, when
 * the code on chain is that build's. Undefined with the reason when neither is known.
 */
export async function currentLayout(ctx: Context, proxy: StoredDeployment, current: Address): Promise<{ layout?: SolcLayout; why?: string }> {
	const p = proxy.proxy!;
	if (p.layout && p.implementation.toLowerCase() === current.toLowerCase()) return { layout: p.layout };
	const impl = ctx.store.all().find((r) => r.address.toLowerCase() === current.toLowerCase() && !r.proxy);
	if (!impl) return { why: `its implementation (${current}) isn't in the records` };
	const c = ctx.contracts.find((x) => x.fqn === impl.artifact && !x.bundled);
	if (!c || !sameCode(impl, c)) return { why: `${impl.label} v${impl.version}'s code isn't in this build` };
	try {
		return { layout: (await solcLayout(ctx.project, c)).layout };
	} catch (err) {
		return { why: (err as Error).message };
	}
}

/** `c`'s layout, to record with a proxy pointing at it; undefined if forge can't tell. */
export async function layoutOf(ctx: Context, c: Contract): Promise<{ layout?: SolcLayout; edited?: boolean; why?: string }> {
	try {
		const r = await solcLayout(ctx.project, c);
		return { layout: r.layout, ...(r.edited ? { edited: true } : {}) };
	} catch (err) {
		return { why: (err as Error).message };
	}
}

// ENS names where an address goes: "vitalik.eth" → the address for the chain being deployed to.
// Names are looked up on Ethereum (on Sepolia when deploying to Sepolia) through their own client. Off the home chain we ask
// for that chain's address (ENSIP-11 coin type) and fall back to the name's default EVM address (ENSIP-19).

import type { AbiParameter, Address, Chain, PublicClient } from "viem";
import { createPublicClient, getAddress, http } from "viem";
import { mainnet, sepolia } from "viem/chains";
import { normalize, toCoinType } from "viem/ens";
import { rpcFor } from "./chain.ts";
import type { Context } from "./deploy.ts";
import { looksLikeName, ValueError } from "./values.ts";

const DEFAULT_EVM = 0x80000000n;
const TTL = 60_000;

export type EnsResult = {
	/** normalized */
	name: string;
	address: Address | null;
	/** where it was looked up, e.g. "Ethereum" */
	via: string;
	/** why it couldn't be looked up (invalid name, RPC error); address is null */
	error?: string;
};

export type Resolver = (name: string) => Promise<EnsResult>;

type Lookup = { client: PublicClient; via: string; coinTypes: bigint[] };

/** Where this context's names resolve: on Sepolia when deploying to Sepolia, else on Ethereum (never on the chain's own RPC, which may be a fork or anvil). */
export function ensHome(ctx: Context): { home: Chain; coinTypes: bigint[] } {
	const { chain } = ctx.chain;
	const home = chain.id === sepolia.id ? sepolia : mainnet;
	// the home chain itself, and anvil (names mean their Ethereum addresses): the plain ETH address
	if (chain.id === home.id || chain.id === 31337 || (ctx.anvil && !ctx.anvil.fork)) return { home, coinTypes: [60n] };
	// elsewhere: the address for this chain (ENSIP-11), then the default EVM address (ENSIP-19)
	const own = chain.id < 0x80000000 ? [toCoinType(chain.id)] : [];
	return { home, coinTypes: [...own, DEFAULT_EVM] };
}

function lookup(ctx: Context): Lookup {
	const { home, coinTypes } = ensHome(ctx);
	return { client: homeClient(ctx, home), via: home.name, coinTypes };
}

const clients = new Map<number, PublicClient>();
function homeClient(ctx: Context, chain: Chain): PublicClient {
	let c = clients.get(chain.id);
	if (!c) {
		c = createPublicClient({ chain, transport: http(rpcFor(chain, ctx.project.config.rpc_endpoints).url) }) as PublicClient;
		clients.set(chain.id, c);
	}
	return c;
}

const resolvers = new WeakMap<Context, Resolver>();

/** Resolves names for this context, caching each answer for a minute. */
export function ensResolver(ctx: Context): Resolver {
	let r = resolvers.get(ctx);
	if (r) return r;
	const cache = new Map<string, { at: number; result: Promise<EnsResult> }>();
	let where: Lookup | undefined;
	r = (input) => {
		let name: string;
		try {
			name = normalize(input.trim());
		} catch (err) {
			return Promise.resolve({ name: input, address: null, via: "", error: `invalid name: ${shortMessage(err)}` });
		}
		const hit = cache.get(name);
		if (hit && Date.now() - hit.at < TTL) return hit.result;
		const result = (async (): Promise<EnsResult> => {
			try {
				where ??= lookup(ctx);
				for (const coinType of where.coinTypes) {
					const address = await where.client.getEnsAddress({ name, coinType });
					if (address) return { name, address: getAddress(address), via: where.via };
				}
				return { name, address: null, via: where.via };
			} catch (err) {
				cache.delete(name); // don't remember a failed lookup
				return { name, address: null, via: where?.via ?? "", error: shortMessage(err) };
			}
		})();
		cache.set(name, { at: Date.now(), result });
		return result;
	};
	resolvers.set(ctx, r);
	return r;
}

function shortMessage(err: unknown) {
	const e = err as { shortMessage?: string; message?: string };
	return (e.shortMessage ?? e.message ?? String(err)).split("\n")[0]!;
}

/** Values with every ENS name in an address slot replaced by its address; throws a ValueError for one that doesn't resolve. */
export async function resolveNames(params: readonly AbiParameter[], values: unknown, resolve: Resolver): Promise<unknown> {
	if (!Array.isArray(values) || values.length !== params.length) return values; // coerceArgs reports it
	return Promise.all(params.map((p, i) => resolveValue(p, values[i], p.name || `arg${i}`, resolve)));
}

export async function resolveValue(param: AbiParameter, value: unknown, path: string, resolve: Resolver): Promise<unknown> {
	const arr = param.type.match(/^(.*)\[\d*\]$/);
	if (arr) {
		if (!Array.isArray(value)) return value;
		const inner = { ...param, type: arr[1]! } as AbiParameter;
		return Promise.all(value.map((v, i) => resolveValue(inner, v, `${path}[${i}]`, resolve)));
	}
	if (param.type === "tuple") {
		const comps = (param as { components?: readonly AbiParameter[] }).components ?? [];
		if (Array.isArray(value)) return Promise.all(comps.map((c, i) => resolveValue(c, value[i], `${path}.${c.name || i}`, resolve)));
		if (value && typeof value === "object") {
			const obj = { ...(value as Record<string, unknown>) };
			await Promise.all(comps.map(async (c, i) => {
				const key = c.name || String(i);
				if (key in obj) obj[key] = await resolveValue(c, obj[key], `${path}.${key}`, resolve);
			}));
			return obj;
		}
		return value;
	}
	if (param.type !== "address" || !looksLikeName(value)) return value;
	const r = await resolve(value as string);
	if (r.address) return r.address;
	throw new ValueError(path, r.error ? `${value}: ${r.error}` : `${r.name} has no address${r.via ? ` (looked up on ${r.via})` : ""}`);
}

export type PrimaryName = { address: Address; name: string | null; via: string; error?: string };

const namers = new WeakMap<Context, (address: Address) => Promise<PrimaryName>>();
const NAME_TTL = 5 * 60_000;

/**
 * An address's primary ENS name for this chain (reverse resolution, checked forward by the
 * Universal Resolver), looked up where forward names are: Ethereum, or Sepolia for Sepolia.
 * Off Ethereum: the name set for that chain (ENSIP-19), else the default one.
 */
export function ensNamer(ctx: Context): (address: Address) => Promise<PrimaryName> {
	let n = namers.get(ctx);
	if (n) return n;
	const cache = new Map<string, { at: number; result: Promise<PrimaryName> }>();
	let where: Lookup | undefined;
	n = (input) => {
		const address = getAddress(input);
		const hit = cache.get(address);
		if (hit && Date.now() - hit.at < NAME_TTL) return hit.result;
		const result = (async (): Promise<PrimaryName> => {
			try {
				where ??= lookup(ctx);
				for (const coinType of where.coinTypes) {
					const name = await where.client.getEnsName({ address, coinType });
					if (name) return { address, name, via: where.via };
				}
				return { address, name: null, via: where.via };
			} catch (err) {
				cache.delete(address);
				return { address, name: null, via: where?.via ?? "", error: shortMessage(err) };
			}
		})();
		cache.set(address, { at: Date.now(), result });
		return result;
	};
	namers.set(ctx, n);
	return n;
}

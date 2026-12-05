// The L1 data fee on rollups: what a transaction pays for posting its data to Ethereum, on top of
// (OP stack) or folded into (Arbitrum) its L2 gas. There's no standard way to ask a chain whether
// it's a rollup, so we probe for the contract each family deploys at a fixed address, once per client.
//
// Linea charges it in the priority fee instead: linea_estimateGas prices a transaction at
// 1.2 × (fixed cost + variable cost × compressed size / gas), the two costs published in every
// block's extraData. quench splits that the same way as the other rollups: the gas price is the
// base fee plus 1.2 × the fixed cost, and 1.2 × variable cost × compressed size is the L1 data.

import { deflateRawSync } from "node:zlib";
import type { Address, Hex, PublicClient } from "viem";
import { decodeFunctionResult, encodeFunctionData, hexToBigInt, numberToHex, parseAbi, serializeTransaction, size } from "viem";

/** OP stack's GasPriceOracle predeploy (Base, OP, Celo, …) */
const GAS_PRICE_ORACLE: Address = "0x420000000000000000000000000000000000000F";
/** Arbitrum's ArbSys precompile: present on every Arbitrum chain (its code reads as 0xfe) */
const ARB_SYS: Address = "0x0000000000000000000000000000000000000064";
/** Arbitrum's NodeInterface: answers eth_call only (not in state) */
const NODE_INTERFACE: Address = "0x00000000000000000000000000000000000000C8";

const oracleAbi = parseAbi(["function getL1Fee(bytes) view returns (uint256)"]);
const nodeAbi = parseAbi(["function gasEstimateL1Component(address to, bool contractCreation, bytes data) payable returns (uint64 gasEstimateForL1, uint256 baseFee, uint256 l1BaseFeeEstimate)"]);

/** Linea mainnet and Linea Sepolia */
const LINEA_CHAINS = new Set([59144, 59141]);

/**
 * op: the L1 fee is charged separately from gas.
 * arbitrum: it's charged as extra L2 gas, which eth_estimateGas includes but a simulation's gasUsed doesn't.
 * linea: it's part of the priority fee, which depends on the transaction's compressed size.
 */
export type Rollup = "op" | "arbitrum" | "linea" | null;

/** Linea's costs (wei per gas, and per compressed byte), from a block's extraData. */
export type LineaCosts = { fixed: bigint; variable: bigint };

/** extraData: version 1, then the fixed cost, the variable cost and an ETH gas price, each a uint32 in kwei. */
export function lineaCosts(extraData: Hex): LineaCosts | undefined {
	if (size(extraData) < 13 || extraData.slice(2, 4) !== "01") return;
	const kwei = (i: number) => hexToBigInt(`0x${extraData.slice(4 + i * 8, 12 + i * 8)}`) * 1000n;
	const costs = { fixed: kwei(0), variable: kwei(1) };
	return costs.fixed || costs.variable ? costs : undefined;
}

/** Linea's margin on the priority fee it suggests (linea_estimateGas). */
const margin = (wei: bigint) => (wei * 12n) / 10n;

const lineaCache = new WeakMap<PublicClient, { at: number; costs: Promise<LineaCosts | undefined> }>();

/** The chain's current Linea costs; undefined if it isn't Linea (or an anvil fork of it, whose blocks are anvil's). */
function lineaNow(client: PublicClient): Promise<LineaCosts | undefined> {
	const hit = lineaCache.get(client);
	if (hit && Date.now() - hit.at < 30_000) return hit.costs;
	const costs = (async () => {
		const id = client.chain?.id ?? (await client.getChainId());
		if (!LINEA_CHAINS.has(id)) return;
		return lineaCosts((await client.getBlock()).extraData);
	})().catch(() => undefined);
	lineaCache.set(client, { at: Date.now(), costs });
	return costs;
}

/** On Linea, the gas price without the L1 data part: the base fee plus Linea's fixed cost (with its margin). */
export async function lineaGasPrice(client: PublicClient, baseFee: bigint): Promise<bigint | undefined> {
	const costs = await lineaNow(client);
	return costs && baseFee + margin(costs.fixed);
}

const kinds = new WeakMap<PublicClient, Promise<Rollup>>();

export function rollupKind(client: PublicClient): Promise<Rollup> {
	let k = kinds.get(client);
	if (!k) {
		const has = (address: Address) => client.getCode({ address }).then((c) => !!c && c !== "0x", () => false);
		k = (async () => ((await has(GAS_PRICE_ORACLE)) ? "op" : (await has(ARB_SYS)) ? "arbitrum" : (await lineaNow(client)) ? "linea" : null))();
		kinds.set(client, k);
	}
	return k;
}

export type TxShape = { to: Address | null; data: Hex; value?: bigint; gas?: bigint; maxFeePerGas?: bigint; maxPriorityFeePerGas?: bigint; from?: Address };

/**
 * The L1 data fee for a transaction, in wei of the chain's gas token: `kind` says how it's charged.
 * `gasPrice` turns Arbitrum's L1 gas into wei. Undefined when the chain isn't a rollup quench knows,
 * or the lookup failed (e.g. Arbitrum's NodeInterface on an anvil fork).
 *
 * On Linea, a transaction that can run on the chain as it is gets Linea's own figure
 * (linea_estimateGas); one that can't (e.g. a call to a contract an earlier step of the plan
 * deploys) gets an estimate from its compressed size, which runs ~15% low.
 */
export async function l1Fee(client: PublicClient, tx: TxShape, gasPrice: bigint): Promise<{ wei: bigint; gas?: bigint; kind: "op" | "arbitrum" | "linea" } | undefined> {
	const kind = await rollupKind(client);
	try {
		if (kind === "linea") {
			const costs = await lineaNow(client);
			if (!costs) return;
			const exact = await lineaEstimate(client, tx);
			if (exact) {
				const data = exact.priorityFeePerGas - margin(costs.fixed);
				return { wei: data > 0n ? data * exact.gasLimit : 0n, kind };
			}
			return { wei: margin(costs.variable * BigInt(await compressedSize(client, tx))), kind };
		}
		if (kind === "op") {
			// unsigned, as the oracle expects (it adds the signature's size itself)
			const raw = serializeTransaction({
				chainId: client.chain?.id ?? (await client.getChainId()),
				type: "eip1559",
				to: tx.to ?? undefined,
				data: tx.data,
				value: tx.value ?? 0n,
				nonce: 0,
				gas: tx.gas ?? 1_000_000n,
				maxFeePerGas: tx.maxFeePerGas ?? gasPrice,
				maxPriorityFeePerGas: tx.maxPriorityFeePerGas ?? 0n,
			});
			const res = await client.call({ to: GAS_PRICE_ORACLE, data: encodeFunctionData({ abi: oracleAbi, functionName: "getL1Fee", args: [raw] }) });
			const wei = decodeFunctionResult({ abi: oracleAbi, functionName: "getL1Fee", data: res.data ?? "0x" });
			return { wei, kind };
		}
		if (kind === "arbitrum") {
			const res = await client.call({
				to: NODE_INTERFACE,
				data: encodeFunctionData({ abi: nodeAbi, functionName: "gasEstimateL1Component", args: [tx.to ?? NODE_INTERFACE, tx.to === null, tx.data] }),
			});
			const [gas] = decodeFunctionResult({ abi: nodeAbi, functionName: "gasEstimateL1Component", data: res.data ?? "0x" });
			return { wei: gas * gasPrice, gas, kind };
		}
	} catch {}
	return undefined;
}

/**
 * linea_estimateGas as the sender, else with no sender: Linea refuses a sender without ether for
 * the gas, and a deployment through the CREATE2 factory doesn't depend on who sends it.
 */
async function lineaEstimate(client: PublicClient, tx: TxShape) {
	const ask = async (from?: Address) => {
		const r = (await client.request({
			method: "linea_estimateGas",
			params: [{ ...(from ? { from } : {}), ...(tx.to ? { to: tx.to } : {}), data: tx.data, ...(tx.value ? { value: numberToHex(tx.value) } : {}) }],
		} as never)) as { gasLimit: Hex; priorityFeePerGas: Hex };
		return { gasLimit: hexToBigInt(r.gasLimit), priorityFeePerGas: hexToBigInt(r.priorityFeePerGas) };
	};
	return (tx.from ? await ask(tx.from).catch(() => undefined) : undefined) ?? (await ask().catch(() => undefined));
}

/** About what Linea's compressor makes of the transaction: deflate is within ~15% on contract bytecode. */
async function compressedSize(client: PublicClient, tx: TxShape): Promise<number> {
	const raw = serializeTransaction({
		chainId: client.chain?.id ?? (await client.getChainId()),
		type: "eip1559",
		to: tx.to ?? undefined,
		data: tx.data,
		value: tx.value ?? 0n,
		nonce: 0,
		gas: tx.gas ?? 1_000_000n,
		maxFeePerGas: 1n,
		maxPriorityFeePerGas: 1n,
	});
	return deflateRawSync(Buffer.from(raw.slice(2), "hex"), { level: 9 }).length;
}

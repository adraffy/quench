// The L1 data fee on rollups: what a transaction pays for posting its data to Ethereum, on top of
// (OP stack) or folded into (Arbitrum) its L2 gas. There's no standard way to ask a chain whether
// it's a rollup, so we probe for the contract each family deploys at a fixed address, once per client.

import type { Address, Hex, PublicClient } from "viem";
import { decodeFunctionResult, encodeFunctionData, parseAbi, serializeTransaction } from "viem";

/** OP stack's GasPriceOracle predeploy (Base, OP, Celo, …) */
const GAS_PRICE_ORACLE: Address = "0x420000000000000000000000000000000000000F";
/** Arbitrum's ArbSys precompile: present on every Arbitrum chain (its code reads as 0xfe) */
const ARB_SYS: Address = "0x0000000000000000000000000000000000000064";
/** Arbitrum's NodeInterface: answers eth_call only (not in state) */
const NODE_INTERFACE: Address = "0x00000000000000000000000000000000000000C8";

const oracleAbi = parseAbi(["function getL1Fee(bytes) view returns (uint256)"]);
const nodeAbi = parseAbi(["function gasEstimateL1Component(address to, bool contractCreation, bytes data) payable returns (uint64 gasEstimateForL1, uint256 baseFee, uint256 l1BaseFeeEstimate)"]);

/**
 * op: the L1 fee is charged separately from gas.
 * arbitrum: it's charged as extra L2 gas, which eth_estimateGas includes but a simulation's gasUsed doesn't.
 */
export type Rollup = "op" | "arbitrum" | null;

const kinds = new WeakMap<PublicClient, Promise<Rollup>>();

export function rollupKind(client: PublicClient): Promise<Rollup> {
	let k = kinds.get(client);
	if (!k) {
		const has = (address: Address) => client.getCode({ address }).then((c) => !!c && c !== "0x", () => false);
		k = (async () => ((await has(GAS_PRICE_ORACLE)) ? "op" : (await has(ARB_SYS)) ? "arbitrum" : null))();
		kinds.set(client, k);
	}
	return k;
}

export type TxShape = { to: Address | null; data: Hex; value?: bigint; gas?: bigint; maxFeePerGas?: bigint; maxPriorityFeePerGas?: bigint };

/**
 * The L1 data fee for a transaction, in wei of the chain's gas token: `kind` says how it's charged.
 * `gasPrice` turns Arbitrum's L1 gas into wei. Undefined when the chain isn't a rollup quench knows,
 * or the lookup failed (e.g. Arbitrum's NodeInterface on an anvil fork).
 */
export async function l1Fee(client: PublicClient, tx: TxShape, gasPrice: bigint): Promise<{ wei: bigint; gas?: bigint; kind: "op" | "arbitrum" } | undefined> {
	const kind = await rollupKind(client);
	try {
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

import { decodeFunctionData, encodeFunctionData, pad, toEventSelector, type Address, type Hex } from "viem";
import { routerV2Abi } from "../../references/abis.ts";
import type { IntegratorConfig } from "../integrator.ts";
import { approveSellCalldata, approveUsdtCalldata, ROUTER, sellCalldata, USDT } from "./baw42-core.ts";

export const EXIT_COST_WARN_BPS = 1000;

export function exitCostBps(cost: bigint, back: bigint) {
  if (cost <= 0n) return null;
  if (back >= cost) return 0;
  // Round up, so a cost just under the 10% gate never slips below it.
  return Number(((cost - back) * 10_000n + cost - 1n) / cost);
}

export function roundTripRequest(market: Address, wallet: Address, cost: bigint, buy: Hex,
  quotes: readonly { token: bigint; otOut: bigint }[], integrator: IntegratorConfig) {
  // Flatten the real buy so all mints precede all redeems in one atomic multicall.
  const decoded = decodeFunctionData({ abi: routerV2Abi, data: buy });
  const mints = decoded.functionName === "multicall" ? decoded.args[0] : [{ allowFailure: false, callData: buy }];
  const sells = quotes.map(({ token, otOut }) => ({
    allowFailure: false, callData: sellCalldata(market, wallet, token, otOut, 1n, integrator),
  }));
  const calls = [
    { from: wallet, to: USDT, data: approveUsdtCalldata(cost) },
    ...quotes.map(({ token, otOut }) => ({ from: wallet, to: market, data: approveSellCalldata(token, otOut) })),
    { from: wallet, to: ROUTER, data: encodeFunctionData({
      abi: routerV2Abi, functionName: "multicall", args: [[...mints, ...sells]],
    }) },
  ];
  const simulation = { validation: false, blockStateCalls: [{ calls }] };
  return { method: "eth_simulateV1" as const, params: [simulation, "latest"] as [typeof simulation, "latest"] };
}

const transfer = toEventSelector("Transfer(address,address,uint256)");
type SimulationCall = {
  status: string;
  error?: unknown;
  logs?: readonly { address: string; topics: readonly string[]; data: string }[] | undefined;
};

export function parseRoundTrip(result: readonly { calls: readonly SimulationCall[] }[] | null, wallet: Address) {
  const calls = result?.[0]?.calls;
  if (!calls?.length || calls.some(call => call.error || call.status !== "0x1")) return null;
  const owner = pad(wallet).toLowerCase();
  let cost = 0n, back = 0n;
  for (const { address, topics, data } of calls.at(-1)!.logs ?? []) {
    if (address.toLowerCase() !== USDT.toLowerCase() || topics[0]?.toLowerCase() !== transfer) continue;
    if (topics.length !== 3 || !/^0x[0-9a-f]{64}$/i.test(data)) return null;
    if (topics[1]!.toLowerCase() === owner) cost += BigInt(data);
    if (topics[2]!.toLowerCase() === owner) back += BigInt(data);
  }
  return cost > 0n ? { cost, back } : null;
}

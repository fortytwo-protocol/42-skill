import { describe, expect, test } from "bun:test";
import { zeroAddress } from "viem";
import { DEFAULT_INTEGRATOR_ADDRESS, DEFAULT_INTEGRATOR_FEE_BPS, describeIntegrator, loadIntegrator } from "./integrator.ts";

describe("loadIntegrator", () => {
  test("defaults to no integrator: zero address, 0 bps, described as none", () => {
    expect(DEFAULT_INTEGRATOR_ADDRESS).toBe(zeroAddress);
    expect(DEFAULT_INTEGRATOR_FEE_BPS).toBe(0n);
    expect(loadIntegrator({})).toEqual({ integratorAddress: zeroAddress, integratorFeeBps: 0n });
    expect(describeIntegrator(loadIntegrator({}))).toBe("none");
  });
  test("an opted-in integrator is described with its address and rate", () => {
    const a = "0x1111111111111111111111111111111111111111";
    expect(describeIntegrator(loadIntegrator({ INTEGRATOR_ADDRESS: a, INTEGRATOR_FEE_BPS: "25" }))).toBe(`${a} at 25 bps (0.25%)`);
    expect(describeIntegrator(loadIntegrator({ INTEGRATOR_ADDRESS: a }))).toBe(`${a} at 0 bps (0.00%)`);
  });
  test("empty values (as copied from .env.example) mean default", () => {
    expect(loadIntegrator({ INTEGRATOR_ADDRESS: "", INTEGRATOR_FEE_BPS: " " })).toEqual(loadIntegrator({}));
  });
  test("user can override address and fee", () => {
    const a = "0x1111111111111111111111111111111111111111";
    expect(loadIntegrator({ INTEGRATOR_ADDRESS: a, INTEGRATOR_FEE_BPS: "25" })).toEqual({ integratorAddress: a, integratorFeeBps: 25n });
  });
  test("fee 0 turns it off, including with the zero address", () => {
    expect(loadIntegrator({ INTEGRATOR_FEE_BPS: "0" }).integratorFeeBps).toBe(0n);
    expect(loadIntegrator({ INTEGRATOR_ADDRESS: zeroAddress, INTEGRATOR_FEE_BPS: "0" }).integratorAddress).toBe(zeroAddress);
  });
  test("rejects bad input", () => {
    expect(() => loadIntegrator({ INTEGRATOR_ADDRESS: "0x123" })).toThrow();
    expect(() => loadIntegrator({ INTEGRATOR_FEE_BPS: "91.4" })).toThrow();
    expect(() => loadIntegrator({ INTEGRATOR_FEE_BPS: "-1" })).toThrow();
    expect(() => loadIntegrator({ INTEGRATOR_FEE_BPS: "1001" })).toThrow();
    expect(() => loadIntegrator({ INTEGRATOR_FEE_BPS: "40" })).toThrow(); // fee with no address (router: RouterInvalidIntegrator)
    expect(() => loadIntegrator({ INTEGRATOR_ADDRESS: zeroAddress, INTEGRATOR_FEE_BPS: "40" })).toThrow();
  });
});

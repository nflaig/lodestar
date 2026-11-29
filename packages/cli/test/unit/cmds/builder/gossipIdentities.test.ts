import {describe, expect, it} from "vitest";
import {parseGossipIdentities} from "../../../../src/cmds/builder/gossipIdentities.js";

describe("gossip identity configuration file", () => {
  const valid = {keystore: "builder-1.json", keystorePassword: "password.txt", deadlineBps: 9750};
  it("accepts a bounded list of keystore paths and exact deadlines", () => {
    expect(parseGossipIdentities([valid])).toEqual([valid]);
    expect(parseGossipIdentities([])).toEqual([]);
  });
  it("accepts an explicit pre-fork index and balance together", () => {
    expect(
      parseGossipIdentities([{...valid, assumeBuilderIndex: 0, assumeBuilderBalanceGwei: 10_000_000_000}])
    ).toEqual([{...valid, assumedIdentity: {index: 0, balanceGwei: 10_000_000_000}}]);
  });
  it.each([
    {assumeBuilderIndex: 1},
    {assumeBuilderBalanceGwei: 10_000_000_000},
    {assumeBuilderIndex: -1, assumeBuilderBalanceGwei: 10},
    {assumeBuilderIndex: 1.5, assumeBuilderBalanceGwei: 10},
    {assumeBuilderIndex: Number.MAX_SAFE_INTEGER + 1, assumeBuilderBalanceGwei: 10},
    {assumeBuilderIndex: "1", assumeBuilderBalanceGwei: 10},
    {assumeBuilderIndex: 1, assumeBuilderBalanceGwei: 0},
    {assumeBuilderIndex: 1, assumeBuilderBalanceGwei: -1},
    {assumeBuilderIndex: 1, assumeBuilderBalanceGwei: 1.5},
    {assumeBuilderIndex: 1, assumeBuilderBalanceGwei: Number.MAX_SAFE_INTEGER + 1},
  ])("rejects an incomplete or invalid assumption %j", (assumption) => {
    expect(() => parseGossipIdentities([{...valid, ...assumption}])).toThrow(
      "Invalid assumed gossip identity at index 0"
    );
  });
  it.each([
    null,
    {},
    "bad",
    [null],
    [1],
    [{...valid, keystore: ""}],
    [{...valid, keystorePassword: 1}],
    [{...valid, deadlineBps: 9750.5}],
    [{...valid, builderPubkey: 1}],
    Array(5).fill(valid),
  ])("rejects malformed config without echoing its contents %j", (value) => {
    expect(() => parseGossipIdentities(value)).toThrow();
  });
});

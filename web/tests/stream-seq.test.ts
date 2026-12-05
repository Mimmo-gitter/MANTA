import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  compareStreamIds,
  getEarliestStreamId,
  parseStreamId,
} from "@/lib/stream-seq";

describe("stream-seq", () => {
  it("parses ms-index ids and bare ms ids", () => {
    assert.deepEqual(parseStreamId("1764700000000-3"), {
      ms: BigInt("1764700000000"),
      index: BigInt(3),
    });
    assert.deepEqual(parseStreamId("1764700000000"), {
      ms: BigInt("1764700000000"),
      index: BigInt(0),
    });
  });

  it("rejects malformed ids", () => {
    assert.throws(() => parseStreamId("abc"), SyntaxError);
    assert.throws(() => parseStreamId("1-2-3"), SyntaxError);
    assert.throws(() => parseStreamId(""), SyntaxError);
  });

  it("compares numerically, not lexicographically", () => {
    assert.equal(compareStreamIds("9-0", "10-0"), -1);
    assert.equal(compareStreamIds("10-0", "9-0"), 1);
    assert.equal(compareStreamIds("5-2", "5-10"), -1);
    assert.equal(compareStreamIds("5-1", "5-1"), 0);
  });

  it("returns the earliest id, which is the safe multi-project resume point", () => {
    assert.equal(
      getEarliestStreamId([
        "1764700000900-0",
        "1764700000100-5",
        "1764700000100-2",
      ]),
      "1764700000100-2",
    );
    assert.equal(getEarliestStreamId([]), null);
  });
});

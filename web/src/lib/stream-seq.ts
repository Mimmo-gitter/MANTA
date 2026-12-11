/**
 * Redis Stream ID helpers (`<milliseconds>-<index>`).
 *
 * The tenant WebSocket stream is ONE stream per tenant
 * (`tenant_stream:{tenant_id}`). Every project's dashboard snapshot reports the
 * tenant-wide stream tail captured BEFORE that snapshot's database read, so
 * snapshots of different projects carry different cursors. Resuming from the
 * EARLIEST of them is the only safe choice: resuming from the latest could skip
 * events that a slower snapshot does not yet reflect. Replayed events are
 * applied idempotently.
 */

interface ParsedStreamId {
  ms: bigint;
  index: bigint;
}

const STREAM_ID_PATTERN = /^(\d+)(?:-(\d+))?$/;

export function parseStreamId(id: string): ParsedStreamId {
  const match = STREAM_ID_PATTERN.exec(id.trim());

  if (!match) {
    throw new SyntaxError(`Invalid stream id: ${id}`);
  }

  return { ms: BigInt(match[1]), index: BigInt(match[2] ?? "0") };
}

export function compareStreamIds(a: string, b: string): number {
  const left = parseStreamId(a);
  const right = parseStreamId(b);

  if (left.ms !== right.ms) {
    return left.ms < right.ms ? -1 : 1;
  }

  if (left.index === right.index) {
    return 0;
  }

  return left.index < right.index ? -1 : 1;
}

export function getEarliestStreamId(
  sequences: readonly string[],
): string | null {
  if (sequences.length === 0) {
    return null;
  }

  return sequences.reduce((earliest, current) =>
    compareStreamIds(current, earliest) < 0 ? current : earliest,
  );
}

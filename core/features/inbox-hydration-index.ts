// SPDX-License-Identifier: LGPL-3.0-only

// Fixed odd base (SHA-256 of empty bytes). The aggregate is an ordered
// fingerprint, not a cryptographic digest or a security boundary.
const BASE =
  0xe3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855n;
const MASK = (1n << 256n) - 1n;

interface Node {
  key: string;
  hash: bigint;
  left?: Node;
  right?: Node;
  height: number;
  size: number;
  power: bigint;
  digest: bigint;
}

function size(node: Node | undefined): number {
  return node?.size ?? 0;
}

function height(node: Node | undefined): number {
  return node?.height ?? 0;
}

// For consecutive sequences A and B, H(A ++ B) = H(A)*BASE^|B| + H(B)
// (mod 2^256). Keeping the power alongside the digest makes concatenation
// associative and constant-time, independent of AVL shape.
function append(before: bigint, power: bigint, after: bigint): bigint {
  return (before * power + after) & MASK;
}

function refresh(node: Node): Node {
  const { left, right } = node;
  const rightPower = right?.power ?? 1n;
  node.height = 1 + Math.max(height(left), height(right));
  node.size = 1 + size(left) + size(right);
  node.power = ((left?.power ?? 1n) * BASE * rightPower) & MASK;
  node.digest = append(
    append(left?.digest ?? 0n, BASE, node.hash),
    rightPower,
    right?.digest ?? 0n,
  );
  return node;
}

function rotateLeft(node: Node, top: Node): Node {
  node.right = top.left;
  top.left = refresh(node);
  return refresh(top);
}

function rotateRight(node: Node, top: Node): Node {
  node.left = top.right;
  top.right = refresh(node);
  return refresh(top);
}

function balance(node: Node): Node {
  let { left, right } = node;
  const tilt = height(left) - height(right);
  if (left && tilt > 1) {
    if (left.right && height(left.right) > height(left.left)) {
      left = rotateLeft(left, left.right);
    }
    return rotateRight(node, left);
  }
  if (right && tilt < -1) {
    if (right.left && height(right.left) > height(right.right)) {
      right = rotateRight(right, right.left);
    }
    return rotateLeft(node, right);
  }
  return refresh(node);
}

function upsert(node: Node | undefined, key: string, hash: bigint): Node {
  if (!node) {
    return { key, hash, height: 1, size: 1, power: BASE, digest: hash };
  }
  if (key < node.key) node.left = upsert(node.left, key, hash);
  else if (key > node.key) node.right = upsert(node.right, key, hash);
  else node.hash = hash;
  return balance(node);
}

function remove(node: Node | undefined, key: string): Node | undefined {
  if (!node) return undefined;
  if (key < node.key) node.left = remove(node.left, key);
  else if (key > node.key) node.right = remove(node.right, key);
  else {
    if (!node.left) return node.right;
    if (!node.right) return node.left;
    let next = node.right;
    while (next.left) next = next.left;
    node.key = next.key;
    node.hash = next.hash;
    node.right = remove(node.right, next.key);
  }
  return balance(node);
}

function sliceLength(total: number, offset: number, count: number): number {
  if (
    !Number.isSafeInteger(offset) || offset < 0 ||
    !Number.isSafeInteger(count) || count < 0
  ) {
    throw new RangeError("Expected a non-negative integer offset and count");
  }
  return Math.min(count, Math.max(0, total - offset));
}

function appendRange(
  node: Node,
  start: number,
  end: number,
  digest: bigint,
): bigint {
  if (start === 0 && end === node.size) {
    return append(digest, node.power, node.digest);
  }
  // Only the two boundary paths ever split a subtree. Use each fully
  // contained subtree's cached aggregate regardless of its row count.
  const pivot = size(node.left);
  if (node.left && start < pivot) {
    digest = appendRange(node.left, start, Math.min(end, pivot), digest);
  }
  if (start <= pivot && pivot < end) digest = append(digest, BASE, node.hash);
  const rightStart = pivot + 1;
  if (node.right && end > rightStart) {
    digest = appendRange(
      node.right,
      Math.max(0, start - rightStart),
      end - rightStart,
      digest,
    );
  }
  return digest;
}

/**
 * Derived AVL index of keys and SHA-256 row hashes, never row values.
 * Callers encode sort direction and tie-breaks into the key (lexical order)
 * and include row identity in the leaf hash.
 */
export class InboxHydrationIndex {
  #root?: Node;

  get size(): number {
    return size(this.#root);
  }

  set(key: string, hash: string): void {
    if (hash.length !== 64 || /[^0-9a-fA-F]/.test(hash)) {
      throw new TypeError("Expected a 64-digit hexadecimal row hash");
    }
    this.#root = upsert(this.#root, key, BigInt(`0x${hash}`));
  }

  delete(key: string): void {
    this.#root = remove(this.#root, key);
  }

  /** Number of keys <= cursor, including when the cursor itself is absent. */
  rank(key: string): number {
    let result = 0;
    let node = this.#root;
    while (node) {
      if (key < node.key) node = node.left;
      else {
        result += size(node.left) + 1;
        if (key === node.key) break;
        node = node.right;
      }
    }
    return result;
  }

  /** Actual count and fixed-width digest for a clipped, zero-based slice.
   * Offset and count are non-negative safe integers.
   */
  fingerprint(offset: number, count: number): string {
    const root = this.#root;
    const length = sliceLength(size(root), offset, count);
    const digest = root && length > 0
      ? appendRange(root, offset, offset + length, 0n)
      : 0n;
    return `${length}:${digest.toString(16).padStart(64, "0")}`;
  }

  /**
   * Start by rank, then walk only the requested keys in order. As with
   * fingerprint, offset and count describe a clipped, zero-based slice.
   * The caller must finish iteration before mutating the index.
   */
  *keys(offset: number, count: number): IterableIterator<string> {
    let remaining = sliceLength(this.size, offset, count);
    if (!remaining) return;
    const stack: Node[] = [];
    let node = this.#root;
    while (node) {
      const pivot = size(node.left);
      if (offset <= pivot) {
        stack.push(node);
        if (offset === pivot) break;
        node = node.left;
      } else {
        offset -= pivot + 1;
        node = node.right;
      }
    }
    for (let entry = stack.pop(); entry; entry = stack.pop()) {
      yield entry.key;
      if (--remaining === 0) return;
      for (node = entry.right; node; node = node.left) stack.push(node);
    }
  }
}

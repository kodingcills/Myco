/**
 * R2 parity sample (R2 draft open item 6, #1308): the seeded, deterministic draw of the parity
 * sample from the R2 primary set.
 *
 * The draft states the rule in Python (`parity.sampleRule`):
 * `random.Random(20261210).sample(sorted(ids of the chosen set), min(10, len(ids)))`. This module
 * reimplements exactly that call, so the sample re-derives from the seed and the task set alone,
 * without a Python interpreter:
 *
 * - CPython's Mersenne Twister (MT19937), seeded from a non-negative int as `random.seed(int)`
 *   does: the int's 32-bit words, least significant first, through `init_by_array`;
 * - `getrandbits(k)` for 0 < k <= 32: one 32-bit output shifted right by 32 - k;
 * - `_randbelow(n)`: k = n.bit_length(), draw getrandbits(k) until it is below n;
 * - `sample(population, k)`: the pool branch when n <= setsize (21, plus 4 ** ceil(log4(3k)) when
 *   k > 5), else the set branch, as `random.Random.sample` does in CPython 3.
 *
 * `sorted` is Python's default string order (by code point); the ids are ASCII, so it is plain
 * code-unit order here. The test also runs Python's own `random` and requires the same sample.
 *
 * Pure. Never reads an outcome, a gate spec or a run.
 */

/** The draft's pinned seed (`parity.sampleRule`, `parity.plan.sample.seed`). */
export const R2_PARITY_SEED = 20261210;
/** The draft's sample size cap (`min(10, len(ids))`). */
export const R2_PARITY_SAMPLE_MAX = 10;

const N = 624;
const M = 397;
const MATRIX_A = 0x9908b0df;
const UPPER = 0x80000000;
const LOWER = 0x7fffffff;

/** CPython's MT19937 state, enough to reproduce `random.Random(seed)` for the calls used here. */
export class PythonMt {
  private readonly mt = new Uint32Array(N);
  private mti = N + 1;

  /** `random.Random(seed)` for a non-negative integer seed. */
  static fromIntSeed(seed: number | bigint): PythonMt {
    let s = BigInt(seed);
    if (s < 0n) s = -s; // CPython seeds from abs(n)
    const key: number[] = [];
    while (s > 0n) {
      key.push(Number(s & 0xffffffffn));
      s >>= 32n;
    }
    if (key.length === 0) key.push(0);
    const r = new PythonMt();
    r.initByArray(key);
    return r;
  }

  private initGenrand(s: number): void {
    this.mt[0] = s >>> 0;
    for (let i = 1; i < N; i++) {
      const prev = this.mt[i - 1] as number;
      const x = (prev ^ (prev >>> 30)) >>> 0;
      // 1812433253 * x + i, mod 2**32, without losing bits to float precision.
      this.mt[i] = (Math.imul(1812433253, x) + i) >>> 0;
    }
    this.mti = N;
  }

  /** init_by_array, as in mt19937ar.c and CPython's _randommodule.c. */
  initByArray(key: readonly number[]): void {
    this.initGenrand(19650218);
    let i = 1;
    let j = 0;
    const len = key.length;
    for (let k = Math.max(N, len); k > 0; k--) {
      const prev = this.mt[i - 1] as number;
      const x = (prev ^ (prev >>> 30)) >>> 0;
      this.mt[i] =
        (((this.mt[i] as number) ^ Math.imul(x, 1664525)) + (key[j] as number) + j) >>> 0;
      i++;
      j++;
      if (i >= N) {
        this.mt[0] = this.mt[N - 1] as number;
        i = 1;
      }
      if (j >= len) j = 0;
    }
    for (let k = N - 1; k > 0; k--) {
      const prev = this.mt[i - 1] as number;
      const x = (prev ^ (prev >>> 30)) >>> 0;
      this.mt[i] = (((this.mt[i] as number) ^ Math.imul(x, 1566083941)) - i) >>> 0;
      i++;
      if (i >= N) {
        this.mt[0] = this.mt[N - 1] as number;
        i = 1;
      }
    }
    this.mt[0] = 0x80000000;
    this.mti = N;
  }

  /** genrand_uint32. */
  nextUint32(): number {
    if (this.mti >= N) {
      if (this.mti === N + 1) this.initGenrand(5489);
      const mag = (y: number) => (y & 1 ? MATRIX_A : 0);
      let kk = 0;
      for (; kk < N - M; kk++) {
        const y = ((this.mt[kk] as number) & UPPER) | ((this.mt[kk + 1] as number) & LOWER);
        this.mt[kk] = ((this.mt[kk + M] as number) ^ (y >>> 1) ^ mag(y)) >>> 0;
      }
      for (; kk < N - 1; kk++) {
        const y = ((this.mt[kk] as number) & UPPER) | ((this.mt[kk + 1] as number) & LOWER);
        this.mt[kk] = ((this.mt[kk + (M - N)] as number) ^ (y >>> 1) ^ mag(y)) >>> 0;
      }
      const y = ((this.mt[N - 1] as number) & UPPER) | ((this.mt[0] as number) & LOWER);
      this.mt[N - 1] = ((this.mt[M - 1] as number) ^ (y >>> 1) ^ mag(y)) >>> 0;
      this.mti = 0;
    }
    let y = this.mt[this.mti++] as number;
    y ^= y >>> 11;
    y = (y ^ ((y << 7) & 0x9d2c5680)) >>> 0;
    y = (y ^ ((y << 15) & 0xefc60000)) >>> 0;
    y ^= y >>> 18;
    return y >>> 0;
  }

  /** getrandbits(k) for 0 < k <= 32 (all this module needs). */
  getrandbits(k: number): number {
    if (!Number.isInteger(k) || k <= 0 || k > 32) throw new RangeError("getrandbits: 0 < k <= 32");
    return this.nextUint32() >>> (32 - k);
  }

  /** _randbelow_with_getrandbits(n), for 0 < n < 2**32. */
  randbelow(n: number): number {
    if (!Number.isInteger(n) || n <= 0 || n >= 2 ** 32)
      throw new RangeError("randbelow: 0 < n < 2**32");
    const k = n.toString(2).length; // n.bit_length()
    let r = this.getrandbits(k);
    while (r >= n) r = this.getrandbits(k);
    return r;
  }

  /** random.Random.sample(population, k), CPython 3. */
  sample<T>(population: readonly T[], k: number): T[] {
    const n = population.length;
    if (!Number.isInteger(k) || k < 0 || k > n)
      throw new RangeError("Sample larger than population or is negative");
    const result: T[] = [];
    let setsize = 21;
    if (k > 5) setsize += 4 ** Math.ceil(Math.log(k * 3) / Math.log(4));
    if (n <= setsize) {
      const pool = [...population];
      for (let i = 0; i < k; i++) {
        const j = this.randbelow(n - i);
        result.push(pool[j] as T);
        pool[j] = pool[n - i - 1] as T;
      }
    } else {
      const selected = new Set<number>();
      for (let i = 0; i < k; i++) {
        let j = this.randbelow(n);
        while (selected.has(j)) j = this.randbelow(n);
        selected.add(j);
        result.push(population[j] as T);
      }
    }
    return result;
  }
}

/** Python's default `sorted` on strings: by code point. */
export function pythonSorted(ids: readonly string[]): string[] {
  const cp = (s: string) => Array.from(s, (c) => c.codePointAt(0) as number);
  return [...ids].sort((a, b) => {
    const x = cp(a);
    const y = cp(b);
    for (let i = 0; i < Math.min(x.length, y.length); i++)
      if (x[i] !== y[i]) return (x[i] as number) - (y[i] as number);
    return x.length - y.length;
  });
}

/**
 * The draft's sample rule: `random.Random(seed).sample(sorted(ids), min(10, len(ids)))`.
 * Refuses duplicate ids (a set has none; a duplicate would change the draw).
 */
export function r2ParitySample(ids: readonly string[], seed: number = R2_PARITY_SEED): string[] {
  if (new Set(ids).size !== ids.length) throw new Error("PARITY_SAMPLE_DUPLICATE_ID");
  const sorted = pythonSorted(ids);
  return PythonMt.fromIntSeed(seed).sample(sorted, Math.min(R2_PARITY_SAMPLE_MAX, sorted.length));
}

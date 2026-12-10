/** Integer work for engine.microbench (J6): xorshift steps, identical in the page and workers. */
export function integerLoop(iterations: number): number {
  let x = 0x9e3779b9;
  for (let i = 0; i < iterations; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
  }
  return x >>> 0;
}

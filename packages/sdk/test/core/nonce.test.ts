import { describe, expect, it } from 'vitest';
import { NonceChain, nonceChain } from '../../src/core/nonce.js';

// Review finding sdk-core-1: a payload consumes its nonce, and only the answer to a stored payload
// hands out the next one. The chain is the page's single "current nonce".

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

describe('NonceChain', () => {
  it('hands each task the nonce the previous answer carried, one task at a time', async () => {
    const chain = new NonceChain('s_page_0001', 'n_page');
    const gate = deferred<void>();
    const seen: string[] = [];
    const first = chain.run(async (nonce) => {
      seen.push(nonce);
      await gate.promise;
      return { value: 1, next: 'n_next_1' };
    });
    const second = chain.run(async (nonce) => {
      seen.push(nonce);
      return { value: 2, next: 'n_next_2' };
    });
    await Promise.resolve();
    // The second task waits for the first answer instead of reusing the held nonce.
    expect(seen).toEqual(['n_page']);
    expect(chain.current).toBeNull();
    gate.resolve();
    expect(await first).toEqual({ value: 1 });
    expect(await second).toEqual({ value: 2 });
    expect(seen).toEqual(['n_page', 'n_next_1']);
    expect(chain.current).toBe('n_next_2');
  });

  it('runs no task once an answer carried no nonce', async () => {
    const chain = new NonceChain('s_page_0001', 'n_page');
    await chain.run(async () => ({ value: 'unacknowledged', next: null }));
    let ran = false;
    const result = await chain.run(async (nonce) => {
      ran = true;
      return { value: nonce, next: null };
    });
    expect(result).toBeNull();
    expect(ran).toBe(false);
  });

  it('is exhausted only when no nonce is left and no task can hand one over', async () => {
    const chain = new NonceChain('s_page_0001', 'n_page');
    expect(chain.exhausted).toBe(false);
    const gate = deferred<void>();
    const held = chain.run(async () => {
      await gate.promise;
      return { value: 0, next: null };
    });
    await Promise.resolve();
    // The running payload holds the nonce; its answer may still hand over the next one.
    expect(chain.current).toBeNull();
    expect(chain.exhausted).toBe(false);
    gate.resolve();
    await held;
    expect(chain.exhausted).toBe(true);
  });

  it('keeps the nonce for the next task when a task sent nothing', async () => {
    const chain = new NonceChain('s_page_0001', 'n_page');
    await chain.run(async (nonce) => ({ value: 'nothing to send', next: nonce }));
    expect(chain.current).toBe('n_page');
  });

  it('does not use a nonce again after a task failed, but keeps serving later calls', async () => {
    const chain = new NonceChain('s_page_0001', 'n_page');
    await expect(
      chain.run(async () => {
        throw new Error('sent, maybe');
      }),
    ).rejects.toThrow('sent, maybe');
    expect(await chain.run(async (nonce) => ({ value: nonce, next: nonce }))).toBeNull();
  });
});

describe('nonceChain', () => {
  it('shares one chain per session and page nonce', () => {
    expect(nonceChain('s_nonce_00001', 'n_a')).toBe(nonceChain('s_nonce_00001', 'n_a'));
    expect(nonceChain('s_nonce_00001', 'n_b')).not.toBe(nonceChain('s_nonce_00001', 'n_a'));
    expect(nonceChain('s_nonce_00002', 'n_a')).not.toBe(nonceChain('s_nonce_00001', 'n_a'));
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Cache } from 'cache-manager';
import { AppCacheService } from './app-cache.service.js';

const createCacheManagerMock = () => {
  const store = new Map<string, unknown>();
  return {
    store,
    get: vi.fn(async (key: string) => store.get(key)),
    set: vi.fn(async (key: string, value: unknown) => {
      store.set(key, value);
    }),
    del: vi.fn(async (key: string) => {
      store.delete(key);
    }),
    clear: vi.fn(async () => {
      store.clear();
    }),
  };
};

describe('AppCacheService', () => {
  let cacheManager: ReturnType<typeof createCacheManagerMock>;
  let service: AppCacheService;

  beforeEach(() => {
    cacheManager = createCacheManagerMock();
    service = new AppCacheService(cacheManager as unknown as Cache);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('prunes expired keys from the tracked map during delPattern without calling del on them', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-19T00:00:00Z'));

    await service.set('deadlines:expired', { ok: true }, 1000);
    await service.set('deadlines:live', { ok: true }, 10_000);

    vi.advanceTimersByTime(2000);

    await service.delPattern('deadlines:');

    expect(cacheManager.del).toHaveBeenCalledTimes(1);
    expect(cacheManager.del).toHaveBeenCalledWith('deadlines:live');
    expect(cacheManager.del).not.toHaveBeenCalledWith('deadlines:expired');
  });

  it('deduplicates concurrent wrap calls for the same key (stampede prevention)', async () => {
    let resolveFactory!: (value: { count: number }) => void;
    const factory = vi.fn(
      () =>
        new Promise<{ count: number }>((resolve) => {
          resolveFactory = resolve;
        }),
    );

    const firstCall = service.wrap('analytics:summary', factory, 5000);
    const secondCall = service.wrap('analytics:summary', factory, 5000);

    // Allow initial async cache.get() calls to settle before resolving factory
    await Promise.resolve();
    await Promise.resolve();
    resolveFactory({ count: 42 });

    const [first, second] = await Promise.all([firstCall, secondCall]);

    expect(factory).toHaveBeenCalledTimes(1);
    expect(first).toEqual({ count: 42 });
    expect(second).toEqual({ count: 42 });
    expect(cacheManager.set).toHaveBeenCalledTimes(1);
  });

  it('cleans up inFlight when factory rejects so subsequent calls retry', async () => {
    const factory = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error('transient db error'))
      .mockResolvedValueOnce('recovered');

    await expect(service.wrap('dashboard:admin', factory, 5000)).rejects.toThrow(
      'transient db error',
    );
    expect(cacheManager.set).not.toHaveBeenCalled();

    const retried = await service.wrap('dashboard:admin', factory, 5000);
    expect(retried).toBe('recovered');
    expect(factory).toHaveBeenCalledTimes(2);
    expect(cacheManager.set).toHaveBeenCalledWith(
      'dashboard:admin',
      'recovered',
      5000,
    );
  });

  it('bypasses cached value and overwrites when forceRefresh is true', async () => {
    await service.set('settings:global', { threshold: 85 }, 60_000);
    const factory = vi.fn(async () => ({ threshold: 90 }));

    const result = await service.wrap('settings:global', factory, 60_000, true);

    expect(factory).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ threshold: 90 });
    expect(cacheManager.store.get('settings:global')).toEqual({ threshold: 90 });
  });
});

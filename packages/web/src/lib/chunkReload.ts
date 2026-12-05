export const CHUNK_RELOAD_KEY = 'calcloak_chunk_reload';

export function isChunkLoadError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const msg = err.message.toLowerCase();
  return (
    err.name === 'ChunkLoadError'
    || msg.includes('failed to fetch dynamically imported module')
    || msg.includes('importing a module script failed')
    || msg.includes('error loading dynamically imported module')
    || msg.includes('is not a valid javascript mime type')
    || msg.includes('failed to load module script')
    || msg.includes('expected a javascript module script')
  );
}

/**
 * Returns true (and sets the session guard key) when err is a chunk-load error
 * AND the guard key is not already set — meaning a reload should be attempted.
 * Returns false for non-chunk errors or when the guard is already set (loop protection).
 */
export function shouldAutoReloadOnChunkError(
  err: unknown,
  storage: Pick<Storage, 'getItem' | 'setItem'>,
): boolean {
  if (!isChunkLoadError(err)) return false;
  if (storage.getItem(CHUNK_RELOAD_KEY) !== null) return false;
  storage.setItem(CHUNK_RELOAD_KEY, '1');
  return true;
}

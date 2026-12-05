/** Returns REDIS_URL, throwing if unset — avoids a silent empty-string client. */
export function requireRedisUrl(): string {
  const url = process.env['REDIS_URL'];
  if (!url) {
    throw new Error('Missing required environment variable: REDIS_URL');
  }
  return url;
}

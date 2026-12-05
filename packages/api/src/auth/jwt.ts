import { jwtVerify, SignJWT } from 'jose';

export const TOKEN_ISSUER = 'calcloak-api';

function getSecret(): Uint8Array {
  const raw = process.env['JWT_SECRET'];
  if (!raw || raw.length < 32) {
    throw new Error('JWT_SECRET must be at least 32 characters');
  }
  return new TextEncoder().encode(raw);
}

export async function signAccessToken(userId: string, role: string): Promise<string> {
  const secret = getSecret();
  return new SignJWT({ userId, role })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setIssuer(TOKEN_ISSUER)
    .setExpirationTime('15m')
    .sign(secret);
}

export async function verifyAccessToken(token: string): Promise<{ userId: string; role: string }> {
  const secret = getSecret();
  const { payload } = await jwtVerify(token, secret, { algorithms: ['HS256'], issuer: TOKEN_ISSUER });
  const userId = payload['userId'];
  const role = payload['role'];
  if (typeof userId !== 'string' || typeof role !== 'string') {
    throw new Error('Invalid token payload: missing userId or role');
  }
  return { userId, role };
}

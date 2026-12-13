import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import type { OpEnvironmentLoadResult } from './op-service.ts';

type Snapshot = Extract<OpEnvironmentLoadResult, { status: 'loaded' }>;
export type CacheRead = (message: string) => Promise<string | undefined>;

// The fingerprint includes the locally resolved token, source and exact declarations.
// Neither it nor the derived keys may appear in transport, errors or status.
function derive(fingerprint: string, context: string, nonce: string, purpose: string) {
  return createHmac('sha256', Buffer.from(fingerprint, 'hex'))
    .update(JSON.stringify(['op-cache-v1', purpose, context, nonce]))
    .digest();
}

export function sealSnapshot(
  message: string,
  context: string,
  fingerprint: string,
  snapshot: Snapshot,
) {
  if (!/^[a-f0-9]{160}$/u.test(message)) return;
  const nonce = message.slice(64, 96);
  if (
    !timingSafeEqual(
      derive(fingerprint, context, nonce, 'request'),
      Buffer.from(message.slice(96), 'hex'),
    )
  )
    return;
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', derive(fingerprint, context, nonce, 'response'), iv);
  const data = cipher.update(JSON.stringify(snapshot), 'utf8');
  return Buffer.concat([iv, data, cipher.final(), cipher.getAuthTag()]).toString('base64');
}

export async function readSnapshot(
  read: CacheRead,
  key: string,
  context: string,
  fingerprint: string,
): Promise<Snapshot | undefined> {
  try {
    const nonce = randomBytes(16).toString('hex');
    const response = await read(
      key + nonce + derive(fingerprint, context, nonce, 'request').toString('hex'),
    );
    if (!response) return;
    const data = Buffer.from(response, 'base64');
    const decipher = createDecipheriv(
      'aes-256-gcm',
      derive(fingerprint, context, nonce, 'response'),
      data.subarray(0, 12),
    );
    decipher.setAuthTag(data.subarray(-16));
    const plaintext = Buffer.concat([decipher.update(data.subarray(12, -16)), decipher.final()]);
    return JSON.parse(plaintext.toString('utf8')) as Snapshot;
  } catch {
    // Unavailable, stale or unauthenticated data is a miss, never a command retry.
    return;
  }
}

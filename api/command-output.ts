import type { CommandOutput } from './types.ts';

export function writeCommandChunk(target: NodeJS.WritableStream, chunk: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    target.write(chunk, (error) => (error ? reject(error) : resolve()));
  });
}

export function redactCommandOutput(write: CommandOutput, values: readonly string[]) {
  const secrets = [...new Set(values.filter(Boolean))].map((value) => Buffer.from(value));
  const pending = { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
  async function emit(stream: 'stdout' | 'stderr', chunk: Buffer, final = false) {
    if (!secrets.length) {
      if (chunk.length) await write(stream, chunk);
      return;
    }
    const bytes = Buffer.concat([pending[stream], chunk]);
    const output: Buffer[] = [];
    let offset = 0;
    let copied = 0;
    while (offset < bytes.length) {
      const available = bytes.subarray(offset);
      const match = secrets.find(
        (secret) =>
          available.length >= secret.length && available.subarray(0, secret.length).equals(secret),
      );
      if (match) {
        output.push(bytes.subarray(copied, offset), Buffer.from('[REDACTED]'));
        offset += match.length;
        copied = offset;
      } else if (
        !final &&
        secrets.some(
          (secret) =>
            available.length < secret.length &&
            secret.subarray(0, available.length).equals(available),
        )
      )
        break;
      else offset++;
    }
    output.push(bytes.subarray(copied, offset));
    pending[stream] = Buffer.from(bytes.subarray(offset));
    if (output.some((part) => part.length)) await write(stream, Buffer.concat(output));
  }
  return {
    write: emit,
    async flush() {
      await Promise.all([
        emit('stdout', Buffer.alloc(0), true),
        emit('stderr', Buffer.alloc(0), true),
      ]);
    },
  };
}

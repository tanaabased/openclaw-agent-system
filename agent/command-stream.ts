import { Readable, Writable } from 'node:stream';
import type { Socket } from 'node:net';

import { writeCommandChunk } from '../api/command-output.ts';
import type { CommandOutput } from '../api/types.ts';

export interface CommandStreams {
  input?: Readable;
  output: CommandOutput;
  signal?: AbortSignal;
}

type StreamFrame =
  | { type: 'ready' | 'eof' }
  | { type: 'input' | 'stdout' | 'stderr'; data: string }
  | { type: 'result'; result: unknown };

const chunkSize = 32 * 1024;
const frameLimit = 1024 * 1024;

export function sendFrame(socket: Socket, frame: StreamFrame): Promise<void> {
  return writeCommandChunk(socket, Buffer.from(JSON.stringify(frame) + '\n'));
}

export async function sendBytes(
  socket: Socket,
  type: 'input' | 'stdout' | 'stderr',
  bytes: Buffer,
) {
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    await sendFrame(socket, {
      type,
      data: bytes.subarray(offset, offset + chunkSize).toString('base64'),
    });
  }
}

export async function* receiveFrames(socket: Socket): AsyncGenerator<unknown> {
  let pending = Buffer.alloc(0);
  for await (const chunk of socket.iterator({ destroyOnReturn: false })) {
    const bytes = Buffer.concat([pending, chunk]);
    let start = 0;
    for (let end = bytes.indexOf(10); end >= 0; end = bytes.indexOf(10, start)) {
      if (end - start > frameLimit) throw new Error('command frame too large');
      yield JSON.parse(bytes.subarray(start, end).toString('utf8')) as unknown;
      start = end + 1;
    }
    pending = Buffer.from(bytes.subarray(start));
    if (pending.length > frameLimit) throw new Error('command frame too large');
  }
  if (pending.length) throw new Error('incomplete command frame');
}

export function frameType(frame: unknown): string {
  return frame && typeof frame === 'object' && 'type' in frame && typeof frame.type === 'string'
    ? frame.type
    : '';
}

export function frameBytes(frame: unknown): Buffer {
  if (
    !frame ||
    typeof frame !== 'object' ||
    !('data' in frame) ||
    typeof frame.data !== 'string' ||
    frame.data.length > Math.ceil(chunkSize / 3) * 4
  )
    throw new Error('invalid command data frame');
  return Buffer.from(frame.data, 'base64');
}

export function readCommandInput(socket: Socket): Readable {
  async function* input() {
    for await (const frame of receiveFrames(socket)) {
      if (frameType(frame) === 'eof') return;
      if (frameType(frame) !== 'input') throw new Error('invalid command input frame');
      yield frameBytes(frame);
    }
    throw new Error('command connection closed before eof');
  }
  return Readable.from(input(), { objectMode: false });
}

export function sendCommandInput(socket: Socket, input?: Readable): () => void {
  const sink = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      void sendBytes(socket, 'input', chunk).then(() => callback(), callback);
    },
    final(callback) {
      void sendFrame(socket, { type: 'eof' }).then(() => callback(), callback);
    },
  });
  const fail = () => socket.destroy();
  input?.once('error', fail);
  sink.on('error', fail);
  if (!input || input.readableEnded) sink.end();
  else input.pipe(sink);
  return () => {
    input?.unpipe(sink);
    input?.removeListener('error', fail);
    sink.destroy();
  };
}

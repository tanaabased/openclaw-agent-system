import { spawn } from 'node:child_process';
import type { Readable } from 'node:stream';

import signalProcessTree from '../utils/signal-process-tree.ts';
import type {
  SetupProcessOptions,
  SetupProcessResult,
  SetupProcessRunner,
} from './lifecycle/setup-runner.ts';

// Match the pinned Codex 0.164.0 command/exec default: 1 MiB per stream.
// Keep this process adapter's loss counts: the native buffered response exposes no truncation metadata.
const defaultStreamBytes = 1024 * 1024;

interface CaptureState {
  kept: number;
  truncated: number;
}
interface CapturedChunk {
  stream: CaptureState;
  data: Buffer;
}

function capture(
  state: CaptureState,
  chunk: Buffer,
  options: SetupProcessOptions,
  chunks: CapturedChunk[],
): void {
  const streamLimit = options.maxOutputBytes ?? defaultStreamBytes;
  const combinedLimit = options.maxCombinedOutputBytes ?? Infinity;
  const combinedBytes = chunks.reduce((total, entry) => total + entry.data.length, 0);
  if (options.outputCapture === 'head') {
    const kept = Math.max(
      0,
      Math.min(chunk.length, streamLimit - state.kept, combinedLimit - combinedBytes),
    );
    if (kept) chunks.push({ stream: state, data: Buffer.from(chunk.subarray(0, kept)) });
    state.kept += kept;
    state.truncated += chunk.length - kept;
    return;
  }
  chunks.push({ stream: state, data: chunk });
  state.kept += chunk.length;
  const discard = (count: number, stream?: CaptureState) => {
    for (let index = 0; count > 0 && index < chunks.length;) {
      const entry = chunks[index]!;
      if (stream && entry.stream !== stream) {
        index++;
        continue;
      }
      const removed = Math.min(count, entry.data.length);
      entry.stream.kept -= removed;
      entry.stream.truncated += removed;
      count -= removed;
      if (removed === entry.data.length) chunks.splice(index, 1);
      else {
        entry.data = Buffer.from(entry.data.subarray(removed));
        index++;
      }
    }
  };
  discard(state.kept - streamLimit, state);
  discard(chunks.reduce((total, entry) => total + entry.data.length, 0) - combinedLimit);
}

function decode(
  state: CaptureState,
  chunks: CapturedChunk[],
  mode: SetupProcessOptions['outputCapture'],
) {
  const bytes = Buffer.concat(
    chunks.filter((entry) => entry.stream === state).map((entry) => entry.data),
  );
  let start = 0;
  let end = bytes.length;
  if (state.truncated > 0 && mode !== 'head') {
    while (start < end && (bytes[start]! & 0xc0) === 0x80) start++;
  } else if (state.truncated > 0 && end > 0) {
    let lead = end - 1;
    while (lead > 0 && (bytes[lead]! & 0xc0) === 0x80) lead--;
    const byte = bytes[lead]!;
    const length =
      byte >= 0xc2 && byte <= 0xdf
        ? 2
        : byte >= 0xe0 && byte <= 0xef
          ? 3
          : byte >= 0xf0 && byte <= 0xf4
            ? 4
            : 1;
    if (end - lead < length) end = lead;
  }
  state.truncated += start + bytes.length - end;
  return bytes.subarray(start, end).toString('utf8');
}

/** Provide the standalone Codex adapter with the bounded process contract used by setup. */
const runCodexSetupProcess: SetupProcessRunner = async (argv, options) =>
  new Promise<SetupProcessResult>((resolve, reject) => {
    for (const limit of [options.maxOutputBytes, options.maxCombinedOutputBytes]) {
      if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) {
        reject(new RangeError('command output limits must be positive safe integers'));
        return;
      }
    }
    const stdout: CaptureState = { kept: 0, truncated: 0 };
    const stderr: CaptureState = { kept: 0, truncated: 0 };
    const chunks: CapturedChunk[] = [];
    let termination: SetupProcessResult['termination'] = 'exit';
    let settled = false;
    let forceTimer: NodeJS.Timeout | undefined;

    const foreground = options.inheritStdio !== undefined;
    const outputAbort = new AbortController();
    const child = spawn(argv[0]!, argv.slice(1), {
      cwd: options.cwd,
      detached: options.killProcessTree && !foreground,
      env: { ...options.baseEnv, ...options.env },
      stdio: foreground
        ? [options.inheritStdio === 'all' ? 'inherit' : 'pipe', 'inherit', 'inherit']
        : ['pipe', 'pipe', 'pipe'],
    });

    const failInput = (error: Error) => {
      inputError = error;
      stop('signal');
    };
    let inputError: Error | undefined;
    const detachInput = () => {
      if (child.stdin) options.stdinStream?.unpipe(child.stdin);
      options.stdinStream?.removeListener('error', failInput);
    };
    child.once('exit', detachInput);
    child.stdin?.once('close', detachInput);

    const stop = (reason: 'signal' | 'timeout') => {
      // Descendants can keep inherited pipes open after the direct child exits.
      if (settled || termination !== 'exit') return;
      termination = reason;
      detachInput();
      child.stdin?.destroy();
      outputAbort.abort();
      signalProcessTree(child, 'SIGTERM');
      forceTimer = setTimeout(() => signalProcessTree(child, 'SIGKILL'), options.killGraceMs);
      forceTimer.unref();
    };
    const timeout = setTimeout(() => stop('timeout'), options.timeoutMs);
    timeout.unref();
    const abort = () => {
      // the terminal sends its interrupt to the foreground child as well.
      if (foreground && options.signal?.reason === 'SIGINT' && process.stdin.isTTY) return;
      stop('signal');
    };
    options.signal?.addEventListener('abort', abort, { once: true });

    let outputError: unknown;
    async function consume(source: Readable, stream: 'stdout' | 'stderr', state: CaptureState) {
      try {
        for await (const chunk of source) {
          capture(state, chunk, options, chunks);
          if (outputAbort.signal.aborted) break;
          if (options.writeOutput) {
            const { promise, resolve } = Promise.withResolvers<void>();
            const cancel = () => resolve();
            outputAbort.signal.addEventListener('abort', cancel, { once: true });
            try {
              await Promise.race([options.writeOutput(stream, chunk), promise]);
            } finally {
              outputAbort.signal.removeEventListener('abort', cancel);
            }
            if (outputAbort.signal.aborted) break;
          }
        }
      } catch (error) {
        outputError = error;
        stop('signal');
      }
    }
    const outputDone = Promise.all([
      child.stdout && consume(child.stdout, 'stdout', stdout),
      child.stderr && consume(child.stderr, 'stderr', stderr),
    ]);
    child.stdin?.on('error', () => undefined);
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (forceTimer) clearTimeout(forceTimer);
      options.signal?.removeEventListener('abort', abort);
      detachInput();
      reject(error);
    });
    child.on('close', async (code, signal) => {
      await outputDone;
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (forceTimer) clearTimeout(forceTimer);
      options.signal?.removeEventListener('abort', abort);
      if (inputError || outputError) {
        reject(inputError ?? outputError);
        return;
      }
      resolve({
        code: termination === 'exit' || (foreground && termination === 'signal') ? code : null,
        killed: termination !== 'exit',
        signal,
        stdout: decode(stdout, chunks, options.outputCapture),
        stderr: decode(stderr, chunks, options.outputCapture),
        termination: termination === 'exit' && signal !== null ? 'signal' : termination,
        ...(stdout.truncated === 0 ? {} : { stdoutTruncatedBytes: stdout.truncated }),
        ...(stderr.truncated === 0 ? {} : { stderrTruncatedBytes: stderr.truncated }),
      });
    });

    if (options.signal?.aborted) abort();
    else if (child.stdin && options.stdinStream && !foreground) {
      options.stdinStream.once('error', failInput);
      options.stdinStream.pipe(child.stdin);
    } else child.stdin?.end(options.input);
  });

export default runCodexSetupProcess;

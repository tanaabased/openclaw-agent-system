import {
  frameBytes,
  frameType,
  readCommandInput,
  receiveFrames,
  sendBytes,
  sendCommandInput,
  sendFrame,
  type CommandStreams,
} from './command-stream.ts';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { chmod, lstat, mkdir, readlink, realpath, symlink, unlink } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { createConnection, createServer, type Server, type Socket } from 'node:net';

import resolveGitWorktreeLayout from '../tools/git/worktree-layout.ts';
import isPathContained from '../utils/is-path-contained.ts';
import nodeErrorCode from '../utils/node-error-code.ts';
import type AgentManifestService from '../manifest/service.ts';
import AgentSystemToolError from '../api/error.ts';

export const agentCommandAuthorityEnvironmentName = 'AGENT_SYSTEM_EXEC_AUTHORITY';
export const agentCommandCapabilityEnvironmentName = 'AGENT_SYSTEM_EXEC_CAPABILITY';

const authorityIdPattern = /^[a-f0-9]{16}$/u;
const capabilityPattern = /^[A-Za-z0-9_-]{43}$/u;
const agentIdPattern = /^[a-z0-9][a-z0-9-]*$/u;
const maximumMessageBytes = 8_192;
const maximumCommandMessageBytes = 1_048_576;
const maximumLeases = 1_024;
const defaultLeaseLifetimeMs = 30 * 60 * 1_000;
const defaultSocketTimeoutMs = 2_000;

const denialReasons = [
  'context-unresolved',
  'issuer-inactive',
  'issuer-directory-unavailable',
  'issuer-directory-unsafe',
  'issuer-socket-path-too-long',
  'issuer-socket-unavailable',
] as const;
type CommandDenialReason = (typeof denialReasons)[number];

type CommandContextFailure =
  | CommandDenialReason
  | 'invalid'
  | 'issuer-unavailable'
  | 'connection-failed'
  | 'connection-timeout'
  | 'response-invalid'
  | 'authority-rejected'
  | 'scope-rejected'
  | 'manifest-unavailable'
  | 'codex-binding-unavailable';

type AuthorityManifestService = Pick<AgentManifestService, 'loadForAgentId'> &
  Partial<Pick<AgentManifestService, 'loadForCommandDirectory'>>;

interface CapabilityLease {
  agentId: string;
  expiresAt: number;
  setupMode?: 'check' | 'apply';
}

interface AuthorityRequest {
  capability: string;
  cwd: string;
  command?: AgentBoundCommand;
  streaming?: true;
}

export interface AgentBoundCommand {
  command: string;
  argv: string[];
  stdin?: string;
}

export interface AgentBoundCommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

export interface CodexCommandContext {
  codexHome: string;
  openClawStateDir?: string;
  threadId: string;
}

type AuthorityResponse =
  | {
      admittedWorkingDirectories: string[];
      agentId: string;
      status: 'allowed' | 'outside-agent-scope';
      workingDirectory: string;
      executesCommands?: true;
      setupMode?: 'check' | 'apply';
    }
  | { status: 'denied'; reason?: 'scope-rejected' | 'manifest-unavailable' };

export interface AgentCommandBinding {
  admittedWorkingDirectories: readonly string[];
  agentId: string;
  workingDirectory: string;
  setupMode?: 'check' | 'apply';
  executeCommand?(
    command: AgentBoundCommand,
    streams?: CommandStreams,
  ): Promise<AgentBoundCommandResult>;
}

export type AgentCommandContext =
  | { status: 'managed'; binding: AgentCommandBinding }
  | { status: 'outside-agent-scope'; admittedWorkingDirectories: readonly string[] }
  | { status: 'unbound' };

export interface AgentCommandAuthorityDependencies {
  currentUid?: number;
  leaseLifetimeMs?: number;
  manifestService: AuthorityManifestService;
  now?: () => number;
  resolveCodexAgentId?(context: CodexCommandContext): Promise<string | undefined>;
  rootDir?: string;
  socketTimeoutMs?: number;
  cache?: { id: string; respond(message: string): string | undefined };
  /** Only a runtime owner with a bound tool registry may offer command execution. */
  executeCommand?(
    command: AgentBoundCommand,
    binding: AgentCommandBinding,
    signal: AbortSignal,
    streams?: CommandStreams,
  ): Promise<AgentBoundCommandResult>;
}

/** Mark one Gateway command descendant as explicitly unbound when authority is unavailable. */
export function deniedAgentCommandEnvironment(
  reason?: CommandDenialReason,
): Record<string, string> {
  return {
    [agentCommandAuthorityEnvironmentName]: 'denied',
    [agentCommandCapabilityEnvironmentName]: reason ? `denied:${reason}` : 'denied',
  };
}

function defaultAuthorityRoot(): string {
  return join(userInfo().homedir, '.config', 'tanaab', 'agent-system', 'runtime');
}

function isRequest(value: unknown): value is AuthorityRequest {
  if (!value || typeof value !== 'object') return false;
  const request = value as Partial<AuthorityRequest>;
  return (
    typeof request.capability === 'string' &&
    capabilityPattern.test(request.capability) &&
    typeof request.cwd === 'string' &&
    request.cwd.length > 0 &&
    request.cwd.length <= 4_096 &&
    !request.cwd.includes('\0') &&
    isAbsolute(request.cwd) &&
    (request.command === undefined || isCommand(request.command)) &&
    (request.streaming === undefined ||
      (request.streaming === true &&
        request.command !== undefined &&
        request.command.stdin === undefined))
  );
}

function isCommand(value: unknown): value is AgentBoundCommand {
  if (!value || typeof value !== 'object') return false;
  const command = value as Partial<AgentBoundCommand>;
  return (
    typeof command.command === 'string' &&
    /^[a-z][a-z0-9-]{0,63}$/u.test(command.command) &&
    Array.isArray(command.argv) &&
    command.argv.length <= 4_096 &&
    command.argv.every((argument) => typeof argument === 'string' && !argument.includes('\0')) &&
    (command.stdin === undefined ||
      (typeof command.stdin === 'string' && Buffer.byteLength(command.stdin) <= 65_536))
  );
}

function isCommandResult(value: unknown): value is AgentBoundCommandResult {
  if (!value || typeof value !== 'object') return false;
  const result = value as Partial<AgentBoundCommandResult>;
  return (
    (result.exitCode === null ||
      (Number.isInteger(result.exitCode) &&
        Number(result.exitCode) >= 0 &&
        Number(result.exitCode) <= 255)) &&
    typeof result.stdout === 'string' &&
    typeof result.stderr === 'string'
  );
}

function isContextResponse(
  value: unknown,
): value is Exclude<AuthorityResponse, { status: 'denied' }> {
  if (!value || typeof value !== 'object') return false;
  const response = value as Partial<Exclude<AuthorityResponse, { status: 'denied' }>>;
  return (
    (response.status === 'allowed' || response.status === 'outside-agent-scope') &&
    typeof response.agentId === 'string' &&
    agentIdPattern.test(response.agentId) &&
    typeof response.workingDirectory === 'string' &&
    isAbsolute(response.workingDirectory) &&
    !response.workingDirectory.includes('\0') &&
    Array.isArray(response.admittedWorkingDirectories) &&
    response.admittedWorkingDirectories.length > 0 &&
    response.admittedWorkingDirectories.every(
      (path) => typeof path === 'string' && isAbsolute(path) && !path.includes('\0'),
    ) &&
    (response.executesCommands === undefined ||
      (response.status === 'allowed' && response.executesCommands === true)) &&
    (response.setupMode === undefined ||
      response.setupMode === 'check' ||
      response.setupMode === 'apply') &&
    response.admittedWorkingDirectories.some((root) =>
      isPathContained(root, response.workingDirectory!),
    ) ===
      (response.status === 'allowed')
  );
}

async function readSocketMessage(
  socket: Socket,
  maximumBytes = maximumMessageBytes,
): Promise<string> {
  return new Promise<string>((resolveMessage, rejectMessage) => {
    let source = Buffer.alloc(0);
    let settled = false;
    const cleanup = () => {
      socket.off('close', onClose);
      socket.off('data', onData);
      socket.off('end', onEnd);
      socket.off('error', onError);
    };
    const rejectOnce = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectMessage(error);
    };
    const onClose = () =>
      rejectOnce(new Error('The Agent System command-authority connection closed early.'));
    const onData = (chunk: string | Buffer) => {
      source = Buffer.concat([source, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
      if (source.length > maximumBytes) {
        rejectOnce(new Error('The Agent System command-authority message is too large.'));
        return;
      }
      const newline = source.indexOf(10);
      if (newline < 0 || settled) return;
      settled = true;
      cleanup();
      socket.pause();
      resolveMessage(source.subarray(0, newline).toString('utf8'));
    };
    const onEnd = () =>
      rejectOnce(new Error('The Agent System command-authority message is incomplete.'));
    const onError = (error: Error) => rejectOnce(error);
    socket.on('close', onClose);
    socket.on('data', onData);
    socket.on('end', onEnd);
    socket.on('error', onError);
    socket.resume();
  });
}

/** Bind native-exec and OpenClaw Codex command descendants to the active agent. */
export default class AgentCommandAuthority {
  readonly #currentUid: number | undefined;
  readonly #leases = new Map<string, CapabilityLease>();
  readonly #leaseLifetimeMs: number;
  readonly #manifestService: AuthorityManifestService;
  readonly #now: () => number;
  readonly #resolveCodexAgentId?: (context: CodexCommandContext) => Promise<string | undefined>;
  readonly #rootDir: string;
  readonly #socketTimeoutMs: number;
  readonly #cache?: AgentCommandAuthorityDependencies['cache'];
  readonly #executeCommand?: AgentCommandAuthorityDependencies['executeCommand'];
  readonly #executions = new Map<
    Socket,
    { controller: AbortController; completion: Promise<unknown> }
  >();
  #authorityId?: string;
  #server?: Server;
  #socketPath?: string;
  #unavailableReason: CommandDenialReason = 'issuer-inactive';

  get unavailableReason(): CommandDenialReason {
    return this.#unavailableReason;
  }

  constructor(dependencies: AgentCommandAuthorityDependencies) {
    this.#currentUid = dependencies.currentUid;
    this.#leaseLifetimeMs = dependencies.leaseLifetimeMs ?? defaultLeaseLifetimeMs;
    this.#manifestService = dependencies.manifestService;
    this.#now = dependencies.now ?? Date.now;
    this.#resolveCodexAgentId = dependencies.resolveCodexAgentId;
    this.#rootDir = resolve(dependencies.rootDir ?? defaultAuthorityRoot());
    this.#socketTimeoutMs = dependencies.socketTimeoutMs ?? defaultSocketTimeoutMs;
    this.#executeCommand = dependencies.executeCommand;
    this.#cache = dependencies.cache;
  }

  async start(): Promise<void> {
    if (this.#server) return;
    let failure: CommandDenialReason = 'issuer-directory-unavailable';
    try {
      await mkdir(this.#rootDir, { mode: 0o700, recursive: true });
      const root = await lstat(this.#rootDir);
      failure = 'issuer-directory-unsafe';
      if (
        !root.isDirectory() ||
        root.isSymbolicLink() ||
        (this.#currentUid !== undefined && root.uid !== this.#currentUid) ||
        (root.mode & 0o077) !== 0 ||
        (await realpath(this.#rootDir)) !== this.#rootDir
      ) {
        throw new Error('The Agent System command-authority directory is unsafe.');
      }

      const authorityId = randomBytes(8).toString('hex');
      const socketPath = join(this.#rootDir, `${authorityId}.sock`);
      if (Buffer.byteLength(socketPath) > 96) {
        failure = 'issuer-socket-path-too-long';
        throw new Error('The Agent System command-authority socket path is too long.');
      }
      failure = 'issuer-socket-unavailable';
      const server = createServer((socket) => this.#accept(socket));
      server.unref();
      server.listen(socketPath);
      try {
        await once(server, 'listening');
        await chmod(socketPath, 0o600);
      } catch (error) {
        server.close();
        await unlink(socketPath).catch(() => undefined);
        throw error;
      }
      this.#authorityId = authorityId;
      this.#server = server;
      this.#socketPath = socketPath;
      if (this.#cache) {
        // Advertise only the public socket name, never an authority capability.
        const link = this.#cacheLink(this.#cache.id);
        const prior = await readlink(link).catch(() => undefined);
        if (
          prior &&
          /^[0-9a-f]{16}\.sock$/u.test(prior) &&
          !(await lstat(join(this.#rootDir, prior)).catch(() => undefined))
        )
          await unlink(link).catch(() => undefined);
        await symlink(authorityId + '.sock', link).catch(() => undefined);
      }
      this.#unavailableReason = 'issuer-inactive';
    } catch (error) {
      this.#unavailableReason = failure;
      throw error;
    }
  }

  #cacheLink(id: string) {
    return join(this.#rootDir, 'cache-' + id);
  }

  async lookupCache(id: string, message: string): Promise<string | undefined> {
    const target = await readlink(this.#cacheLink(id));
    if (!/^[0-9a-f]{16}\.sock$/u.test(target)) return;
    const socket = createConnection(join(this.#rootDir, target));
    // A cache miss is always safe. Bound the whole exchange, not just idle time.
    const timer = setTimeout(() => socket.destroy(), 250);
    try {
      await once(socket, 'connect');
      socket.write(JSON.stringify({ cache: message }) + '\n');
      return await readSocketMessage(socket, maximumCommandMessageBytes);
    } finally {
      clearTimeout(timer);
      socket.destroy();
    }
  }

  async stop(): Promise<void> {
    if (this.#cache && this.#authorityId) {
      const link = this.#cacheLink(this.#cache.id);
      if ((await readlink(link).catch(() => undefined)) === this.#authorityId + '.sock')
        await unlink(link).catch(() => undefined);
    }
    const server = this.#server;
    const socketPath = this.#socketPath;
    this.#server = undefined;
    this.#socketPath = undefined;
    this.#authorityId = undefined;
    this.#unavailableReason = 'issuer-inactive';
    this.#leases.clear();
    const executions = [...this.#executions.entries()];
    for (const [socket, execution] of executions) {
      execution.controller.abort();
      socket.destroy();
    }
    await Promise.allSettled(executions.map(([, execution]) => execution.completion));
    if (server) {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
    if (socketPath) await unlink(socketPath).catch(() => undefined);
  }

  issue(agentId: string, setupMode?: 'check' | 'apply'): Record<string, string> {
    const normalizedAgentId = agentId.trim();
    if (!this.#server || !this.#authorityId || !agentIdPattern.test(normalizedAgentId)) {
      return deniedAgentCommandEnvironment(this.#unavailableReason);
    }
    this.#prune();
    while (this.#leases.size >= maximumLeases) {
      const oldest = this.#leases.keys().next().value as string | undefined;
      if (!oldest) break;
      this.#leases.delete(oldest);
    }
    const capability = randomBytes(32).toString('base64url');
    this.#leases.set(capability, {
      agentId: normalizedAgentId,
      expiresAt: this.#now() + this.#leaseLifetimeMs,
      ...(setupMode === undefined ? {} : { setupMode }),
    });
    return {
      [agentCommandAuthorityEnvironmentName]: this.#authorityId,
      [agentCommandCapabilityEnvironmentName]: capability,
    };
  }

  async resolve(
    environment: Readonly<NodeJS.ProcessEnv>,
    cwd: string,
  ): Promise<AgentCommandBinding | undefined> {
    const context = await this.classify(environment, cwd);
    if (context.status === 'outside-agent-scope') throw this.#unresolved('scope-rejected');
    return context.status === 'managed' ? context.binding : undefined;
  }

  /** Invalid authority throws; only authenticated contexts may be outside agent scope. */
  async classify(
    environment: Readonly<NodeJS.ProcessEnv>,
    cwd: string,
  ): Promise<AgentCommandContext> {
    const authorityId = environment[agentCommandAuthorityEnvironmentName]?.trim();
    const capability = environment[agentCommandCapabilityEnvironmentName]?.trim();
    if (
      environment[agentCommandAuthorityEnvironmentName] === undefined &&
      environment[agentCommandCapabilityEnvironmentName] === undefined
    )
      return this.#resolveCodex(environment, cwd);
    if (
      !authorityId ||
      !capability ||
      !authorityIdPattern.test(authorityId) ||
      !capabilityPattern.test(capability) ||
      !isAbsolute(cwd)
    ) {
      if (authorityId === 'denied') {
        const reason = denialReasons.find((value) => capability === `denied:${value}`);
        if (reason) throw this.#unresolved(reason);
      }
      throw this.#unresolved(
        authorityId === 'denied' && capability === 'denied' ? 'issuer-unavailable' : 'invalid',
      );
    }

    const socketPath = join(this.#rootDir, `${authorityId}.sock`);
    const socket = createConnection(socketPath);
    let timedOut = false;
    socket.setTimeout(this.#socketTimeoutMs, () => {
      timedOut = true;
      socket.destroy();
    });
    try {
      await once(socket, 'connect');
      socket.write(`${JSON.stringify({ capability, cwd })}\n`);
      const response = JSON.parse(await readSocketMessage(socket)) as unknown;
      if (!isContextResponse(response)) throw this.#responseFailure(response);
      if (response.status === 'outside-agent-scope') {
        return {
          status: 'outside-agent-scope',
          admittedWorkingDirectories: response.admittedWorkingDirectories,
        };
      }
      return {
        status: 'managed',
        binding: {
          admittedWorkingDirectories: response.admittedWorkingDirectories,
          agentId: response.agentId,
          workingDirectory: response.workingDirectory,
          ...(response.setupMode === undefined ? {} : { setupMode: response.setupMode }),
          ...(response.executesCommands === true
            ? {
                executeCommand: (command: AgentBoundCommand, streams?: CommandStreams) =>
                  this.#runCommand(socketPath, capability, cwd, command, streams),
              }
            : {}),
        },
      };
    } catch (error) {
      if (error instanceof AgentSystemToolError) throw error;
      throw this.#unresolved(
        timedOut
          ? 'connection-timeout'
          : error instanceof SyntaxError
            ? 'response-invalid'
            : 'connection-failed',
      );
    } finally {
      socket.destroy();
    }
  }

  async #runCommand(
    socketPath: string,
    capability: string,
    cwd: string,
    command: AgentBoundCommand,
    streams?: CommandStreams,
  ): Promise<AgentBoundCommandResult> {
    const request = JSON.stringify({
      capability,
      cwd,
      command,
      ...(streams ? { streaming: true } : {}),
    });
    if (!isCommand(command) || Buffer.byteLength(request) > maximumCommandMessageBytes)
      throw this.#unresolved();
    const socket = createConnection(socketPath);
    // The tool runtime or its enclosing setup scope owns the shorter execution deadline.
    socket.setTimeout(3_601_000, () => socket.destroy());
    let detachInput: (() => void) | undefined;
    const abort = () => socket.destroy();
    streams?.signal?.addEventListener('abort', abort, { once: true });
    try {
      streams?.signal?.throwIfAborted();
      await once(socket, 'connect', { signal: streams?.signal });
      socket.write(`${request}\n`);
      if (streams) {
        const frames = receiveFrames(socket);
        if (frameType((await frames.next()).value) !== 'ready') throw this.#unresolved();
        detachInput = sendCommandInput(socket, streams.input);
        for await (const frame of frames) {
          const type = frameType(frame);
          if (type === 'stdout' || type === 'stderr') await streams.output(type, frameBytes(frame));
          else if (
            type === 'result' &&
            frame &&
            typeof frame === 'object' &&
            'result' in frame &&
            isCommandResult(frame.result)
          )
            return frame.result;
          else throw this.#unresolved();
        }
        throw this.#unresolved();
      }
      const response: unknown = JSON.parse(
        await readSocketMessage(socket, maximumCommandMessageBytes),
      );
      if (!isCommandResult(response)) throw this.#unresolved();
      return response;
    } catch {
      throw new AgentSystemToolError(
        'execution_failed',
        'The bound Agent System command could not complete.',
      );
    } finally {
      streams?.signal?.removeEventListener('abort', abort);
      detachInput?.();
      socket.destroy();
    }
  }

  #accept(socket: Socket): void {
    socket.on('error', () => socket.destroy());
    socket.setTimeout(this.#socketTimeoutMs, () => socket.destroy());
    void this.#respond(socket).catch(() => {
      if (!socket.destroyed) socket.end(`${JSON.stringify({ status: 'denied' })}\n`);
    });
  }

  async #respond(socket: Socket): Promise<void> {
    const source = await readSocketMessage(
      socket,
      this.#executeCommand ? maximumCommandMessageBytes : maximumMessageBytes,
    );
    let parsed: unknown;
    try {
      parsed = JSON.parse(source);
    } catch {
      parsed = undefined;
    }
    if (
      this.#cache &&
      parsed &&
      typeof parsed === 'object' &&
      'cache' in parsed &&
      typeof parsed.cache === 'string'
    ) {
      const response = this.#cache.respond(parsed.cache);
      socket.end(response && response.length < maximumCommandMessageBytes ? response + '\n' : '\n');
      return;
    }
    const response = isRequest(parsed)
      ? await this.#authorize(parsed)
      : ({ status: 'denied' } as const);
    if (isRequest(parsed) && parsed.command && response.status === 'allowed') {
      if (
        !this.#executeCommand ||
        !this.#server ||
        socket.destroyed ||
        this.#executions.size >= 16
      ) {
        socket.end(`${JSON.stringify({ status: 'denied' })}\n`);
        return;
      }
      socket.setTimeout(0);
      const controller = new AbortController();
      const abort = () => controller.abort();
      socket.once('close', abort);
      const input = parsed.streaming ? readCommandInput(socket) : undefined;
      const completion = Promise.resolve().then(async () => {
        if (input) await sendFrame(socket, { type: 'ready' });
        return this.#executeCommand!(
          parsed.command!,
          {
            agentId: response.agentId,
            workingDirectory: response.workingDirectory,
            admittedWorkingDirectories: response.admittedWorkingDirectories,
          },
          controller.signal,
          input
            ? { input, output: (stream, bytes) => sendBytes(socket, stream, bytes) }
            : undefined,
        );
      });
      this.#executions.set(socket, { controller, completion });
      try {
        const result = await completion;
        const serialized = JSON.stringify(result);
        if (!isCommandResult(result) || Buffer.byteLength(serialized) > maximumCommandMessageBytes)
          throw this.#unresolved();
        if (input) {
          await sendFrame(socket, { type: 'result', result });
          socket.end();
        } else socket.end(`${serialized}\n`);
      } finally {
        input?.destroy();
        socket.off('close', abort);
        this.#executions.delete(socket);
      }
      return;
    }
    socket.end(
      `${JSON.stringify(response.status === 'allowed' && this.#executeCommand ? { ...response, executesCommands: true } : response)}\n`,
    );
  }

  async #authorize(request: AuthorityRequest): Promise<AuthorityResponse> {
    this.#prune();
    const lease = this.#leases.get(request.capability);
    if (!lease || lease.expiresAt <= this.#now()) return { status: 'denied' };
    const response = await this.#authorizeAgent(lease.agentId, request.cwd);
    return response.status === 'allowed' && lease.setupMode
      ? { ...response, setupMode: lease.setupMode }
      : response;
  }

  async #authorizeAgent(agentId: string, cwd: string): Promise<AuthorityResponse> {
    const loaded = await this.#manifestService.loadForAgentId(agentId, 'service');
    if (loaded.status !== 'loaded' || loaded.manifest.agent.id !== agentId) {
      return { status: 'denied', reason: 'manifest-unavailable' };
    }

    const roots = [loaded.scope.workspaceDir];
    if (loaded.manifest.git?.worktrees) {
      try {
        const layout = resolveGitWorktreeLayout(
          loaded.scope.workspaceDir,
          loaded.manifest.git.worktrees,
        );
        roots.push(layout.worktreeRoot, ...Object.values(layout.localRepositories));
      } catch {
        return { status: 'denied', reason: 'scope-rejected' };
      }
    }
    const canonicalRoots = await Promise.all(
      roots.map(async (path) => {
        try {
          return await realpath(path);
        } catch (error) {
          if (nodeErrorCode(error) === 'ENOENT') return undefined;
          throw error;
        }
      }),
    );
    if (!canonicalRoots[0]) return { status: 'denied', reason: 'scope-rejected' };
    const admittedWorkingDirectories = canonicalRoots.filter(
      (path): path is string => path !== undefined,
    );
    let workingDirectory: string;
    try {
      workingDirectory = await realpath(cwd);
    } catch {
      return { status: 'denied', reason: 'scope-rejected' };
    }
    if (!admittedWorkingDirectories.some((root) => isPathContained(root, workingDirectory))) {
      const target = await this.#manifestService.loadForCommandDirectory?.(
        workingDirectory,
        'service',
      );
      if (
        !target ||
        (target.status !== 'unmanaged' &&
          (target.status !== 'loaded' || target.manifest.agent.id !== agentId))
      ) {
        return { status: 'denied', reason: 'scope-rejected' };
      }
      return {
        status: 'outside-agent-scope',
        admittedWorkingDirectories,
        agentId,
        workingDirectory,
      };
    }
    return {
      admittedWorkingDirectories,
      agentId,
      status: 'allowed',
      workingDirectory,
    };
  }

  async #resolveCodex(
    environment: Readonly<NodeJS.ProcessEnv>,
    cwd: string,
  ): Promise<AgentCommandContext> {
    const threadId = environment.CODEX_THREAD_ID?.trim();
    if (!threadId) {
      if (environment.CODEX_THREAD_ID !== undefined) throw this.#unresolved('invalid');
      return { status: 'unbound' };
    }
    const codexHome = environment.CODEX_HOME?.trim();
    const openClawStateDir = environment.OPENCLAW_STATE_DIR?.trim();
    if (
      !codexHome ||
      !isAbsolute(codexHome) ||
      codexHome.includes('\0') ||
      (openClawStateDir !== undefined &&
        (!isAbsolute(openClawStateDir) || openClawStateDir.includes('\0'))) ||
      threadId.length > 256 ||
      !isAbsolute(cwd) ||
      !this.#resolveCodexAgentId
    ) {
      throw this.#unresolved('invalid');
    }
    let agentId: string | undefined;
    try {
      agentId = await this.#resolveCodexAgentId({
        codexHome,
        ...(openClawStateDir === undefined ? {} : { openClawStateDir }),
        threadId,
      });
    } catch {
      throw this.#unresolved('codex-binding-unavailable');
    }
    if (!agentId) {
      if (openClawStateDir !== undefined) throw this.#unresolved('codex-binding-unavailable');
      return { status: 'unbound' };
    }
    if (!agentIdPattern.test(agentId)) throw this.#unresolved('codex-binding-unavailable');
    let response: AuthorityResponse;
    try {
      response = await this.#authorizeAgent(agentId, cwd);
    } catch {
      throw this.#unresolved('authority-rejected');
    }
    if (!isContextResponse(response)) throw this.#responseFailure(response);
    if (response.status === 'outside-agent-scope') {
      return {
        status: 'outside-agent-scope',
        admittedWorkingDirectories: response.admittedWorkingDirectories,
      };
    }
    return {
      status: 'managed',
      binding: {
        admittedWorkingDirectories: response.admittedWorkingDirectories,
        agentId: response.agentId,
        workingDirectory: response.workingDirectory,
      },
    };
  }

  #prune(): void {
    const now = this.#now();
    for (const [capability, lease] of this.#leases) {
      if (lease.expiresAt <= now) this.#leases.delete(capability);
    }
  }

  #responseFailure(response: unknown): AgentSystemToolError {
    if (
      response &&
      typeof response === 'object' &&
      'status' in response &&
      response.status === 'denied'
    ) {
      const reason = 'reason' in response ? response.reason : undefined;
      return this.#unresolved(
        reason === 'scope-rejected' || reason === 'manifest-unavailable'
          ? reason
          : 'authority-rejected',
      );
    }
    return this.#unresolved('response-invalid');
  }

  #unresolved(reason: CommandContextFailure = 'authority-rejected'): AgentSystemToolError {
    const reasonCode = `command-context-${reason}`;
    return new AgentSystemToolError(
      'agent_not_resolved',
      `Agent System could not verify the active agent command context. reason=${reasonCode}`,
      false,
      undefined,
      { stage: 'authorization', category: 'state-or-configuration', reasonCode },
    );
  }
}

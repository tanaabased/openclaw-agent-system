import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

import {
  withPrivateStateLock,
  assertPrivateStateLocksHeld,
} from '../../core/private-state-lock-context.ts';
import type { BoundStorage } from '../../agent/storage/storage-lifecycle.ts';
import AgentSystemToolError from '../../api/error.ts';
import ensurePrivateStateDirectories, {
  assertPrivateDirectory,
} from '../../core/ensure-private-state-directories.ts';
import PrivateStateFile from '../../core/private-state-file.ts';
import acquirePrivateStateFileLock, {
  privateStateFileLockBusyErrorCode,
} from '../../core/private-state-file-lock.ts';
import isPathContained from '../../utils/is-path-contained.ts';
import nodeErrorCode from '../../utils/node-error-code.ts';
import { assertGoogleResult, type default as GoogleClient } from './client.ts';
import type { GoogleCredentials } from './credentials.ts';

export interface GoogleActivationReceipt {
  agentId: string;
  generation: string;
  account: string;
  fingerprint: string;
  contents: string;
}

type ReceiptStorage = Pick<BoundStorage['installation'], 'read' | 'write'>;

/** Own immutable credential generations; child processes work on disposable copies. */
export default class GoogleStore {
  constructor(
    private readonly rootDir: string | undefined,
    private readonly client: GoogleClient,
    private readonly receipts: () => Promise<ReceiptStorage>,
    private readonly currentUid = process.getuid?.(),
    private readonly hostHome?: string,
  ) {}

  private locationPaths(agentId: string, configuredHome?: string) {
    const home = this.hostHome ?? configuredHome;
    if ((!this.rootDir && home === undefined) || !/^[a-z0-9][a-z0-9-]*$/u.test(agentId))
      throw new AgentSystemToolError(
        'configuration_unavailable',
        'Google private state is unavailable.',
      );
    if (home !== undefined && (!isAbsolute(home) || home.includes('\0') || resolve(home) === '/'))
      throw new AgentSystemToolError(
        'configuration_unavailable',
        'GOG_HOME must be an absolute private directory.',
      );
    const root = resolve(this.rootDir ?? home!);
    const directories =
      home === undefined
        ? [
            root,
            join(root, agentId),
            join(root, agentId, 'tools'),
            join(root, agentId, 'tools', 'gog'),
          ]
        : [resolve(home)];
    const directory = directories.at(-1)!;
    return {
      directory,
      directories,
      overridden: home !== undefined,
      legacyReceipt: new PrivateStateFile({
        directories,
        path: join(directory, 'current.json'),
        label: 'Google installation receipt',
        maximumBytes: 4096,
        currentUid: this.currentUid,
      }),
    };
  }

  async #existingHome(paths: ReturnType<GoogleStore['locationPaths']>) {
    try {
      for (const directory of paths.directories) {
        assertPrivateDirectory(await lstat(directory), {
          label: 'Google state',
          currentUid: this.currentUid,
        });
      }
      return await realpath(paths.directory);
    } catch (error) {
      if (nodeErrorCode(error) === 'ENOENT') return undefined;
      throw error;
    }
  }

  #validateReceipt(
    value: unknown,
    agentId: string,
    ownerRequired: boolean,
  ): GoogleActivationReceipt {
    const receipt = value as Partial<GoogleActivationReceipt> | null;
    if (
      !receipt ||
      typeof receipt.generation !== 'string' ||
      !/^[0-9a-f-]{36}$/u.test(receipt.generation) ||
      typeof receipt.account !== 'string' ||
      typeof receipt.fingerprint !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(receipt.fingerprint) ||
      typeof receipt.contents !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(receipt.contents)
    )
      throw new AgentSystemToolError(
        'configuration_unavailable',
        'Google installation receipt is invalid. Run install.',
      );
    if (receipt.agentId !== agentId && (ownerRequired || receipt.agentId !== undefined))
      throw new AgentSystemToolError(
        'tool_identity_mismatch',
        'This Google home is not owned by the active agent. Select a separate GOG_HOME.',
      );
    const { generation, account, fingerprint, contents } = receipt;
    return { agentId, generation, account, fingerprint, contents };
  }

  async #legacyActivation(file: PrivateStateFile, agentId: string, ownerRequired: boolean) {
    const source = await file.read();
    if (source === undefined) return undefined;
    let value: unknown;
    try {
      value = JSON.parse(source);
    } catch {
      throw new AgentSystemToolError(
        'configuration_unavailable',
        'Google installation receipt is invalid. Run install.',
      );
    }
    return this.#validateReceipt(value, agentId, ownerRequired);
  }

  async #activation(storage: ReceiptStorage, home: string, agentId: string) {
    const { googleActivations } = await storage.read({ googleActivations: { home } });
    const row = googleActivations[0];
    return row && this.#validateReceipt(row.value, agentId, true);
  }

  async #activeHome(agentId: string, configuredHome?: string) {
    const home = await this.#existingHome(this.locationPaths(agentId, configuredHome));
    if (!home) return undefined;
    return { home, receipt: await this.#activation(await this.receipts(), home, agentId) };
  }

  async assertLocation(
    agentId: string,
    configuredHome: string | undefined,
    workspaces: readonly string[],
  ) {
    const paths = this.locationPaths(agentId, configuredHome);
    // resolve existing parents too, so a symlink cannot hide a home inside a workspace.
    const canonical = async (path: string): Promise<string> => {
      try {
        return await realpath(path);
      } catch (error) {
        if (nodeErrorCode(error) !== 'ENOENT' || dirname(path) === path) throw error;
        return join(await canonical(dirname(path)), basename(path));
      }
    };
    const home = await canonical(paths.directory);
    for (const workspace of workspaces) {
      if (isPathContained(await canonical(resolve(workspace)), home))
        throw new AgentSystemToolError(
          'configuration_unavailable',
          'Google private state must remain outside agent workspaces and worktrees.',
        );
    }
  }

  location(agentId: string, configuredHome?: string) {
    return this.locationPaths(agentId, configuredHome).directory;
  }

  environment(home: string, password: string): Record<string, string> {
    return {
      GOG_HOME: home,
      HOME: home,
      XDG_CONFIG_HOME: join(home, 'config'),
      XDG_DATA_HOME: join(home, 'data'),
      XDG_STATE_HOME: join(home, 'state'),
      XDG_CACHE_HOME: join(home, 'cache'),
      GOG_CONFIG_DIR: join(home, 'config'),
      GOG_DATA_DIR: join(home, 'data'),
      GOG_STATE_DIR: join(home, 'state'),
      GOG_CACHE_DIR: join(home, 'cache'),
      GOG_KEYRING_BACKEND: 'file',
      GOG_KEYRING_PASSWORD: password,
      GOG_AUTH_MODE: 'stored',
    };
  }

  async #copy(source: string, destination?: string): Promise<string> {
    const hash = createHash('sha256');
    let bytes = 0;
    let files = 0;
    const walk = async (path: string, relative: string): Promise<void> => {
      const stat = await lstat(path);
      if (
        stat.isSymbolicLink() ||
        stat.mode & 0o077 ||
        (this.currentUid !== undefined && stat.uid !== this.currentUid)
      )
        throw new Error('Google state must be privately owned regular files and directories.');
      if (stat.isDirectory()) {
        if (destination) await mkdir(join(destination, relative), { mode: 0o700 });
        for (const name of (await readdir(path)).sort())
          await walk(join(path, name), join(relative, name));
        return;
      }
      if (!stat.isFile() || stat.nlink !== 1 || ++files > 128 || stat.size > 1048576)
        throw new Error('Google state is invalid or too large.');
      const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const opened = await handle.stat();
        if (opened.ino !== stat.ino || opened.dev !== stat.dev || !opened.isFile())
          throw new Error('Google state changed while being inspected.');
        const content = await handle.readFile();
        bytes += content.length;
        if (bytes > 1048576) throw new Error('Google state exceeds the supported size.');
        hash.update(JSON.stringify(relative)).update(content);
        if (destination)
          await writeFile(join(destination, relative), content, { mode: 0o600, flag: 'wx' });
      } finally {
        await handle.close();
      }
    };
    // destination itself is a private mkdtemp; copy only the four explicitly owned path kinds.
    for (const kind of ['config', 'data', 'state', 'cache']) await walk(join(source, kind), kind);
    return hash.digest('hex');
  }

  async inspect(
    agentId: string,
    account: string,
    material: GoogleCredentials,
    configuredHome?: string,
  ): Promise<'missing' | 'drift' | 'ready'> {
    const active = await this.#activeHome(agentId, configuredHome);
    if (!active?.receipt) return 'missing';
    return this.#inspectGeneration(active.home, active.receipt, account, material);
  }

  async #inspectGeneration(
    home: string,
    receipt: GoogleActivationReceipt,
    account: string,
    material: GoogleCredentials,
  ): Promise<'drift' | 'ready'> {
    if (receipt.account !== account || receipt.fingerprint !== material.fingerprint) return 'drift';
    const generation = join(home, receipt.generation);
    const stat = await lstat(generation);
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.mode & 0o077)
      throw new Error('Google generation is unsafe.');
    return (await this.#copy(generation)) === receipt.contents ? 'ready' : 'drift';
  }

  async acquire(
    agentId: string,
    account: string,
    material: GoogleCredentials,
    workspaceDir?: string,
    excludedDirectories: readonly string[] = [],
    signal?: AbortSignal,
    configuredHome?: string,
  ) {
    await this.assertLocation(agentId, configuredHome, workspaceDir ? [workspaceDir] : []);
    const active = await this.#activeHome(agentId, configuredHome);
    if (
      !active?.receipt ||
      active.receipt.account !== account ||
      active.receipt.fingerprint !== material.fingerprint
    )
      throw new AgentSystemToolError(
        'configuration_unavailable',
        'Google credentials require openclaw agent-system install.',
      );
    return this.#lease(
      active.home,
      active.receipt,
      material,
      workspaceDir,
      excludedDirectories,
      signal,
    );
  }

  async #lease(
    directory: string,
    receipt: GoogleActivationReceipt,
    material: GoogleCredentials,
    workspaceDir?: string,
    excludedDirectories: readonly string[] = [],
    signal?: AbortSignal,
  ) {
    const home = await mkdtemp(join(tmpdir(), 'agent-system-google-'));
    try {
      const contents = await this.#copy(join(directory, receipt.generation), home);
      if (contents !== receipt.contents)
        throw new Error('Google state changed while being copied.');
      if (workspaceDir)
        await this.client
          .withScope(excludedDirectories, signal)
          .checkVersion(this.environment(home, material.password), workspaceDir, receipt.account);
      return {
        environment: this.environment(home, material.password),
        sensitiveValues: material.sensitiveValues,
        async dispose() {
          await rm(home, { recursive: true, force: true });
        },
      };
    } catch (error) {
      await rm(home, { recursive: true, force: true });
      throw error;
    }
  }

  async reconcile(
    agentId: string,
    account: string,
    material: GoogleCredentials,
    workspaceDir: string,
    excludedDirectories: readonly string[] = [],
    configuredHome?: string,
  ): Promise<'created' | 'updated' | 'unchanged'> {
    await this.assertLocation(agentId, configuredHome, workspaceDir ? [workspaceDir] : []);
    const client = this.client.withScope(excludedDirectories);
    const paths = this.locationPaths(agentId, configuredHome);
    await ensurePrivateStateDirectories({
      directories: paths.directories,
      label: 'Google state',
      currentUid: this.currentUid,
    });
    const directory = await realpath(paths.directory);
    const lock = await acquirePrivateStateFileLock(directory, {
      staleMs: 120000,
      retries: { retries: 0, factor: 1, minTimeout: 0, maxTimeout: 0 },
    }).catch((error) => {
      if (nodeErrorCode(error) !== privateStateFileLockBusyErrorCode) throw error;
      throw new AgentSystemToolError(
        'configuration_unavailable',
        'Google installation is busy for this home. Retry install after the current installation finishes.',
      );
    });
    try {
      return await withPrivateStateLock(lock, async () => {
        const storage = await this.receipts();
        const active = await this.#activation(storage, directory, agentId);
        const previous =
          active ?? (await this.#legacyActivation(paths.legacyReceipt, agentId, paths.overridden));
        if (
          previous &&
          (await this.#inspectGeneration(directory, previous, account, material)) === 'ready'
        ) {
          const lease = await this.#lease(directory, previous, material);
          try {
            await client.verify(lease.environment, workspaceDir, account);
          } finally {
            await lease.dispose();
          }
          if (!active) {
            await storage.write([
              {
                table: 'googleActivations',
                action: 'insert',
                row: { home: directory, value: previous },
              },
            ]);
            await paths.legacyReceipt.remove();
          }
          return 'unchanged';
        }
        const generation = randomUUID();
        const home = join(directory, generation);
        await mkdir(home, { mode: 0o700 });
        let installed = false;
        try {
          for (const kind of ['config', 'data', 'state', 'cache'])
            await mkdir(join(home, kind), { mode: 0o700 });
          await writeFile(join(home, 'config', 'config.json'), '{"keyring_backend":"file"}\n', {
            mode: 0o600,
            flag: 'wx',
          });
          const environment = this.environment(home, material.password);
          // version checking also happens before imports, so unknown GoG versions cannot write state.
          await client.checkVersion(environment, workspaceDir, account);
          assertGoogleResult(
            await client.run(
              environment,
              workspaceDir,
              account,
              ['auth', 'credentials', '-'],
              material.clientJSON,
            ),
          );
          assertGoogleResult(
            await client.run(
              environment,
              workspaceDir,
              account,
              ['auth', 'tokens', 'import', '-'],
              material.tokenJSON,
            ),
          );
          await client.verify(environment, workspaceDir, account);
          const contents = await this.#copy(home);
          await storage.write([
            {
              table: 'googleActivations',
              action: active ? 'save' : 'insert',
              row: {
                home: directory,
                value: {
                  agentId,
                  generation,
                  account,
                  fingerprint: material.fingerprint,
                  contents,
                },
              },
            },
          ]);
          installed = true;
          if (!active && previous) await paths.legacyReceipt.remove();
          assertPrivateStateLocksHeld();
          if (previous)
            await rm(join(directory, previous.generation), { recursive: true, force: true });
          return previous ? 'updated' : 'created';
        } finally {
          if (!installed) await rm(home, { recursive: true, force: true });
        }
      });
    } finally {
      await lock.release();
    }
  }
}

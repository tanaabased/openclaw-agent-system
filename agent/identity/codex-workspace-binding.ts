import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, normalize, resolve } from 'node:path';

import type { CodexLauncherRecord } from './codex-shell-launcher.ts';

import discoverManifest from '../../manifest/discover.ts';
import { loadDiscoveredManifest, type AgentManifestLoadResult } from '../../manifest/load.ts';

export const codexWorkspaceBindingFileName = 'workspace-binding.json';
const maximumBindingBytes = 16 * 1024;

export interface CodexWorkspaceBinding {
  schemaVersion: 1;
  credentialScope?: string;
  launcher?: CodexLauncherRecord;
  workspaceDir: string;
}

export type CodexWorkspacePreview =
  | {
      status: 'ready';
      workspaceDir: string;
      manifest: Exclude<AgentManifestLoadResult, { status: 'unresolved' }>;
    }
  | {
      status: 'invalid-workspace';
      workspaceDir: string;
      code: 'workspace-missing' | 'workspace-not-directory' | 'workspace-inspection-failed';
      message: string;
    };

export type CodexWorkspaceBindingInspection =
  | { status: 'unbound'; path: string }
  | { status: 'invalid'; path: string; code: string; message: string }
  | {
      status: 'bound';
      path: string;
      binding: CodexWorkspaceBinding;
      preview: CodexWorkspacePreview;
    };

export type BindCodexWorkspaceResult =
  | {
      status: 'bound';
      path: string;
      binding: CodexWorkspaceBinding;
      preview: CodexWorkspacePreview;
    }
  | { status: 'confirmation-required'; path: string; preview: CodexWorkspacePreview }
  | {
      status: 'rejected';
      path: string;
      preview: Extract<CodexWorkspacePreview, { status: 'invalid-workspace' }>;
    };

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function codexWorkspaceBindingPath(pluginData: string): string {
  return join(resolve(pluginData), codexWorkspaceBindingFileName);
}

function parseBinding(value: unknown): CodexWorkspaceBinding | undefined {
  if (!record(value)) return undefined;
  if (
    Object.keys(value).some(
      (key) => !['schemaVersion', 'workspaceDir', 'credentialScope', 'launcher'].includes(key),
    )
  )
    return undefined;
  const credentialScope = value.credentialScope;
  if (
    credentialScope !== undefined &&
    (typeof credentialScope !== 'string' ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(
        credentialScope,
      ))
  )
    return undefined;
  if (value.schemaVersion !== 1 || typeof value.workspaceDir !== 'string') return undefined;
  if (!isAbsolute(value.workspaceDir) || normalize(value.workspaceDir) !== value.workspaceDir) {
    return undefined;
  }
  let launcher: CodexLauncherRecord | undefined;
  if (value.launcher !== undefined) {
    const candidate = value.launcher;
    if (
      !record(candidate) ||
      Object.keys(candidate).some((key) => key !== 'path' && key !== 'sha256') ||
      typeof candidate.path !== 'string' ||
      !isAbsolute(candidate.path) ||
      normalize(candidate.path) !== candidate.path ||
      candidate.path.includes('\0') ||
      typeof candidate.sha256 !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(candidate.sha256)
    )
      return undefined;
    launcher = { path: candidate.path, sha256: candidate.sha256 };
  }
  return {
    schemaVersion: 1,
    workspaceDir: value.workspaceDir,
    ...(credentialScope ? { credentialScope } : {}),
    ...(launcher && { launcher }),
  };
}

/** Resolve a selected directory and report its current manifest state. */
export async function previewCodexWorkspace(workspaceDir: string): Promise<CodexWorkspacePreview> {
  const requestedWorkspace = resolve(workspaceDir);
  let canonicalWorkspace: string;
  try {
    canonicalWorkspace = await realpath(requestedWorkspace);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return {
      status: 'invalid-workspace',
      workspaceDir: requestedWorkspace,
      code: code === 'ENOENT' ? 'workspace-missing' : 'workspace-inspection-failed',
      message:
        code === 'ENOENT'
          ? 'The selected workspace does not exist.'
          : 'The selected workspace could not be inspected.',
    };
  }

  try {
    if (!(await stat(canonicalWorkspace)).isDirectory()) {
      return {
        status: 'invalid-workspace',
        workspaceDir: canonicalWorkspace,
        code: 'workspace-not-directory',
        message: 'The selected workspace must be a directory.',
      };
    }
  } catch {
    return {
      status: 'invalid-workspace',
      workspaceDir: canonicalWorkspace,
      code: 'workspace-inspection-failed',
      message: 'The selected workspace could not be inspected.',
    };
  }

  const discovery = await discoverManifest(canonicalWorkspace);
  return {
    status: 'ready',
    workspaceDir: canonicalWorkspace,
    manifest: await loadDiscoveredManifest(discovery),
  };
}

/** Read the single persisted Codex workspace binding and preview its live state. */
export async function inspectCodexWorkspaceBinding(
  pluginData: string,
): Promise<CodexWorkspaceBindingInspection> {
  const path = codexWorkspaceBindingPath(pluginData);
  let bindingStats;
  try {
    bindingStats = await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'unbound', path };
    return {
      status: 'invalid',
      path,
      code: 'binding-read-failed',
      message: 'The Codex workspace binding could not be read.',
    };
  }

  if (!bindingStats.isFile()) {
    return {
      status: 'invalid',
      path,
      code: 'binding-not-regular-file',
      message: 'The Codex workspace binding must be a regular file.',
    };
  }
  if (bindingStats.size > maximumBindingBytes) {
    return {
      status: 'invalid',
      path,
      code: 'binding-too-large',
      message: 'The Codex workspace binding is too large.',
    };
  }

  let contents: Buffer;
  try {
    contents = await readFile(path);
  } catch {
    return {
      status: 'invalid',
      path,
      code: 'binding-read-failed',
      message: 'The Codex workspace binding could not be read.',
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(contents)) as unknown;
  } catch {
    return {
      status: 'invalid',
      path,
      code: 'binding-invalid',
      message: 'The Codex workspace binding is malformed.',
    };
  }

  const binding = parseBinding(parsed);
  if (!binding) {
    return {
      status: 'invalid',
      path,
      code: 'binding-invalid',
      message: 'The Codex workspace binding is malformed.',
    };
  }

  return {
    status: 'bound',
    path,
    binding,
    preview: await previewCodexWorkspace(binding.workspaceDir),
  };
}

export async function readBoundCodexWorkspace(pluginData: string) {
  const inspected = await inspectCodexWorkspaceBinding(pluginData);
  if (inspected.status === 'invalid') throw new Error(inspected.message);
  if (inspected.status === 'unbound') throw new Error('A Codex workspace binding is required.');
  if (inspected.preview.status === 'invalid-workspace') throw new Error(inspected.preview.message);
  if (inspected.preview.manifest.status !== 'loaded')
    throw new Error('The bound workspace requires a readable, valid agent.yaml.');
  return { binding: inspected.binding, loaded: inspected.preview.manifest };
}

/** Persist one confirmed workspace pointer, replacing any earlier binding. */
export async function bindCodexWorkspace(
  pluginData: string,
  workspaceDir: string,
  options: {
    allowInactive?: boolean;
    installLauncher?(existing?: CodexLauncherRecord): Promise<CodexLauncherRecord | undefined>;
  } = {},
): Promise<BindCodexWorkspaceResult> {
  const path = codexWorkspaceBindingPath(pluginData);
  const preview = await previewCodexWorkspace(workspaceDir);
  if (preview.status === 'invalid-workspace') return { status: 'rejected', path, preview };
  if (preview.manifest.status !== 'loaded' && options.allowInactive !== true) {
    return { status: 'confirmation-required', path, preview };
  }

  const existing = await inspectCodexWorkspaceBinding(pluginData);
  const previous = existing.status === 'bound' ? existing.binding : undefined;
  const launcher = (await options.installLauncher?.(previous?.launcher)) ?? previous?.launcher;
  const binding: CodexWorkspaceBinding = {
    ...(previous?.workspaceDir === preview.workspaceDir
      ? previous
      : { credentialScope: randomUUID(), schemaVersion: 1, workspaceDir: preview.workspaceDir }),
    ...(launcher && { launcher }),
  };
  const temporaryPath = join(dirname(path), `.${codexWorkspaceBindingFileName}.${randomUUID()}`);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  try {
    await writeFile(temporaryPath, `${JSON.stringify(binding, null, 2)}\n`, {
      encoding: 'utf8',
      flag: 'wx',
      mode: 0o600,
    });
    await rename(temporaryPath, path);
  } finally {
    await rm(temporaryPath, { force: true });
  }

  return { status: 'bound', path, binding, preview };
}

/** Remove the active pointer without changing the workspace or its manifest. */
export async function unbindCodexWorkspace(
  pluginData: string,
): Promise<{ status: 'unbound'; path: string }> {
  const path = codexWorkspaceBindingPath(pluginData);
  await rm(path, { force: true });
  return { status: 'unbound', path };
}

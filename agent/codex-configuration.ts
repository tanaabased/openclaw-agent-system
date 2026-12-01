import { dirname, resolve } from 'node:path';

import PrivateStateFile from '../core/private-state-file.ts';

interface CodexConfiguration {
  // Install still checks for a pre-SQLite store before initializing any database.
  storage?: unknown;
  cleanup?: unknown;
}

export async function readCodexConfiguration(
  pluginData: string,
): Promise<CodexConfiguration | undefined> {
  const path = resolve(pluginData, 'instance', 'config.json');
  const file = new PrivateStateFile({
    directories: [dirname(path)],
    currentUid: process.getuid?.(),
    label: 'Agent System installation configuration',
    maximumBytes: 64 * 1024,
    path,
  });
  const source = await file.read();
  if (source === undefined) return;
  let config: unknown;
  try {
    config = JSON.parse(source);
  } catch {
    throw new SyntaxError('Invalid Agent System JSON configuration in instance/config.json.');
  }
  if (
    !config ||
    typeof config !== 'object' ||
    Array.isArray(config) ||
    Object.keys(config).some(
      (key) => key !== 'storage' && key !== 'cleanup' && key !== 'onePassword',
    )
  )
    throw new SyntaxError('Unrecognized setting in instance/config.json.');
  return config;
}

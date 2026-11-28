// the installed launcher is copied out of the plugin cache. resolve the active plugin on every run.
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

interface InstalledPlugin {
  name: string;
  installed: boolean;
  enabled: boolean;
  marketplaceName: string;
  version: string;
}

async function main(args: string[]) {
  let home = process.env.CODEX_HOME || join(homedir(), '.codex');
  if (args[0] === '--codex-home') {
    args.shift();
    const value = args.shift();
    if (!value || value.startsWith('-')) throw new Error('--codex-home requires a directory');
    home = value;
  }
  home = resolve(home);
  const env = { ...process.env, CODEX_HOME: home };
  let installed: InstalledPlugin[];
  try {
    const json = execFileSync('codex', ['plugin', 'list', '--json'], {
      env,
      cwd: home,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    installed = JSON.parse(json).installed.filter(
      (p: InstalledPlugin) => p.name === 'agent-system' && p.installed && p.enabled,
    );
  } catch {
    throw new Error(
      'could not list installed plugins. check CODEX_HOME and run codex plugin list --json.',
    );
  }
  if (installed.length !== 1)
    throw new Error('enable one Agent System plugin in the selected Codex profile.');
  const { marketplaceName, version } = installed[0]!;
  for (const value of [marketplaceName, version])
    if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9._+-]*$/iu.test(value))
      throw new Error('invalid installed plugin identity');
  const root = join(home, 'plugins/cache', marketplaceName, 'agent-system', version);
  const manifest = JSON.parse(await readFile(join(root, '.codex-plugin/plugin.json'), 'utf8'));
  if (manifest.name !== 'agent-system' || manifest.version !== version)
    throw new Error(
      'installed plugin cache disagrees with Codex. refresh the Agent System plugin.',
    );
  const runtime = join(root, 'dist/codex/codex-runtime.js');
  const data = join(home, 'plugins/data', 'agent-system-' + marketplaceName);
  process.execve!(
    process.execPath,
    [process.execPath, runtime, 'operator', '--plugin-data', data, ...args],
    env,
  );
}

main(process.argv.slice(2)).catch((error: Error) => {
  process.stderr.write(`agent-system: ${error.message}\n`);
  process.exitCode = 1;
});

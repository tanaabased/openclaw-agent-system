import { codexLauncherBanner } from '../agent/identity/codex-shell-launcher.ts';
import codexOpAssets from './codex-op-assets.ts';
import { chmod, mkdir, mkdtemp, rm } from 'node:fs/promises';

import { format, resolveConfig } from 'prettier';

import { automationReportSchema } from '../agent/automations/automation-report-schema.ts';

import stageRuntimePackage from './stage-runtime-package.ts';

function nativeAssets(prefix: string): Bun.BunPlugin {
  return {
    name: 'agent-system-native-assets',
    setup(build) {
      build.onResolve({ filter: /^@1password\/sdk-core$/ }, () => ({
        path: `${prefix}op-sdk-core.cjs`,
        external: true,
      }));
      build.onResolve({ filter: /^@napi-rs\/keyring$/ }, () => ({
        path: 'codex-keyring',
        namespace: 'codex-keyring',
      }));
      build.onLoad({ filter: /.*/, namespace: 'codex-keyring' }, () => ({
        contents: `import {createRequire} from 'node:module'; const binding = createRequire(import.meta.url)('${prefix}keyring.darwin-' + process.arch + '.node'); export const { AsyncEntry, findCredentialsAsync } = binding;`,
        loader: 'js',
      }));
    },
  };
}

await Bun.write(
  'agent/automations/automation-report.schema.json',
  await format(JSON.stringify(automationReportSchema), {
    ...(await resolveConfig('agent/automations/automation-report.schema.json')),
    parser: 'json',
  }),
);

await mkdir('.cache', { recursive: true });
const stage = await mkdtemp('.cache/runtime-');
try {
  const codex = `${stage}/codex`;
  await codexOpAssets(codex);

  const results = await Promise.all([
    Bun.build({
      entrypoints: ['cli/codex-launcher.ts'],
      outdir: codex,
      target: 'node',
      format: 'cjs',
      naming: 'agent-system.cjs',
      banner: codexLauncherBanner,
    }),
    Bun.build({
      entrypoints: ['manifest/public.ts'],
      outdir: stage,
      target: 'node',
      format: 'esm',
      packages: 'bundle',
      naming: 'manifest.js',
    }),
    Bun.build({
      entrypoints: ['index.ts', 'environment/memory-secret-provider-entry.ts'],
      outdir: stage,
      target: 'node',
      format: 'esm',
      packages: 'bundle',
      external: ['openclaw'],
      plugins: [nativeAssets('./codex/')],
      sourcemap: 'external',
      minify: false,
      naming: '[name].js',
    }),
    Bun.build({
      entrypoints: ['agent/codex-runtime.ts'],
      outdir: codex,
      target: 'node',
      format: 'esm',
      packages: 'bundle',
      plugins: [
        nativeAssets('./'),
        {
          name: 'standalone-codex-no-host-runtime',
          setup(build) {
            build.onResolve({ filter: /^openclaw(?:\/|$)/ }, (args) => {
              // The existing cleanup reader uses only this portable path resolver.
              if (args.path === 'openclaw/plugin-sdk/state-paths') return;
              throw new Error(
                `Standalone Codex must not import the OpenClaw host: ${args.path} from ${args.importer}`,
              );
            });
          },
        },
      ],
      sourcemap: 'external',
      minify: false,
      naming: '[name].js',
    }),
  ]);

  if (results.some(({ success }) => !success)) {
    for (const result of results) {
      for (const log of result.logs) process.stderr.write(`${String(log)}\n`);
    }
    throw new Error('runtime build failed');
  }

  await chmod(`${codex}/agent-system.cjs`, 0o755);

  const declarations = Bun.spawn(
    [
      'node',
      './node_modules/typescript/bin/tsc',
      '-p',
      'manifest/tsconfig.build.json',
      '--outDir',
      `${stage}/types`,
    ],
    { stdout: 'inherit', stderr: 'inherit' },
  );
  if ((await declarations.exited) !== 0) throw new Error('manifest declaration build failed');

  await stageRuntimePackage(stage);
} finally {
  await rm(stage, { recursive: true, force: true });
}

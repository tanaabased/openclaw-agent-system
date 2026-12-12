import { cp, mkdir, rename, rm } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';

import plugin from '../openclaw.plugin.json' with { type: 'json' };
import hooks from '../hooks/hooks.json' with { type: 'json' };
import metadata from '../package.json' with { type: 'json' };

// keep the public schema types available without making OPENCLAW capture a runtime
// dependency for declarations. use the same locked version as the bundled code.
async function stageManifestTypes(stage: string) {
  const types = join(stage, 'types');
  const vendor = join(types, 'typebox');
  for await (const path of new Bun.Glob('**/*.d.ts').scan({ cwd: types })) {
    const file = join(types, path);
    const source = await Bun.file(file).text();
    if (!source.includes("from 'typebox'")) continue;
    const target = relative(dirname(file), join(vendor, 'index.mjs'));
    await Bun.write(file, source.replaceAll("from 'typebox'", `from './${target}'`));
  }
  await cp('node_modules/typebox/build', vendor, {
    recursive: true,
    filter: (path) => !path.endsWith('.mjs') && !path.endsWith('.map'),
  });
  await cp('node_modules/typebox/license', join(vendor, 'LICENSE'));
}

/** assemble the same package root for linked development and both registries. */
export default async function stageRuntimePackage(stage: string) {
  await stageManifestTypes(stage);
  const paths = [
    ...metadata.files.filter(
      (path) => !path.endsWith('/') && !path.endsWith('.ts') && path !== 'openclaw.plugin.json',
    ),
    '.codex-plugin/plugin.json',
    'agent/tasks/assessment/assessment-result.ts',
    'agent/automations/automation-report.schema.json',
  ];
  for (const pattern of [
    'agent/storage/{installation-migrations,migrations}/**/*.sql',
    '{channels,tools}/**/*.md',
    '{skills,bin,assets}/**/*',
  ]) {
    for await (const path of new Bun.Glob(pattern).scan({ onlyFiles: true })) paths.push(path);
  }
  for (const path of paths) {
    const destination = join(stage, path);
    await mkdir(dirname(destination), { recursive: true });
    await cp(path, destination);
  }
  // translate checkout-relative paths only in the generated descriptors.
  const project = (value: unknown) =>
    JSON.parse(
      JSON.stringify(value, (_, v) =>
        typeof v === 'string' ? v.replace(/^(\.\/|\$\{PLUGIN_ROOT\}\/)?dist\//, '$1') : v,
      ),
    );
  await Bun.write(
    join(stage, 'openclaw.plugin.json'),
    JSON.stringify(project(plugin), null, 2) + '\n',
  );
  await Bun.write(
    join(stage, 'hooks/hooks.json'),
    JSON.stringify(hooks, null, 2).replaceAll('/dist/codex/', '/codex/') + '\n',
  );
  const pkg = {
    ...metadata,
    scripts: undefined,
    devDependencies: undefined,
    optionalDependencies: undefined,
    overrides: undefined,
    patchedDependencies: undefined,
    files: undefined,
    dependencies: undefined,
    openclaw: {
      ...metadata.openclaw,
      extensions: metadata.openclaw.runtimeExtensions,
      runtimeExtensions: undefined,
    },
  };
  await Bun.write(join(stage, 'package.json'), JSON.stringify(project(pkg), null, 2) + '\n');
  const previous = stage + '-old';
  try {
    await rename('dist', previous);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  try {
    await rename(stage, 'dist');
  } catch (e) {
    await rename(previous, 'dist').catch(() => {});
    throw e;
  }
  await rm(previous, { recursive: true, force: true });
}

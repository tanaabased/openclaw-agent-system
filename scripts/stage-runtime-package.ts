import { cp, mkdir, rename, rm } from 'node:fs/promises';
import { dirname, join, posix, relative } from 'node:path';

import ts from 'typescript';
import plugin from '../openclaw.plugin.json' with { type: 'json' };
import hooks from '../hooks/hooks.json' with { type: 'json' };
import metadata from '../package.json' with { type: 'json' };

// The plugin loader inventories every file. Keep TypeBox's declaration graph
// in one file without flattening distinct modules or exposing a global "typebox".
async function stageManifestTypes(stage: string) {
  const types = join(stage, 'types');
  const vendor = join(types, 'typebox');
  const prefix = `@tanaab/openclaw-agent-system/internal/typebox-${metadata.dependencies.typebox}/`;
  const modules = new Map<string, string>();
  async function collect(id: string): Promise<void> {
    if (modules.has(id)) return;
    modules.set(id, '');
    const path = join('node_modules/typebox/build', id.replace(/\.mjs$/, '.d.mts'));
    const source = await Bun.file(path).text();
    const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest);
    const edits: { start: number; end: number; value: string }[] = [];
    for (const node of file.statements) {
      if (ts.canHaveModifiers(node)) {
        const declare = ts.getModifiers(node)?.find((m) => m.kind === ts.SyntaxKind.DeclareKeyword);
        if (declare) edits.push({ start: declare.getStart(file), end: declare.end, value: '' });
      }
      if (!ts.isImportDeclaration(node) && !ts.isExportDeclaration(node)) continue;
      const ref = node.moduleSpecifier;
      if (!ref || !ts.isStringLiteral(ref)) continue;
      const target = posix.join(posix.dirname(id), ref.text);
      if (!ref.text.startsWith('.') || target.startsWith('../'))
        throw new Error('Unexpected TypeBox dependency: ' + ref.text);
      await collect(target);
      edits.push({ start: ref.getStart(file) + 1, end: ref.end - 1, value: prefix + target });
    }
    let body = source;
    for (const { start, end, value } of edits.sort((a, b) => b.start - a.start))
      body = body.slice(0, start) + value + body.slice(end);
    modules.set(id, `declare module '${prefix}${id}' {\n${body}\n}\n`);
  }
  await collect('index.mjs');
  for await (const path of new Bun.Glob('**/*.d.ts').scan({ cwd: types })) {
    const file = join(types, path);
    const source = await Bun.file(file).text();
    if (!source.includes("from 'typebox'")) continue;
    const target = relative(dirname(file), join(vendor, 'index.d.ts'));
    await Bun.write(
      file,
      `/// <reference path="${target}" />\n` +
        source.replaceAll("from 'typebox'", `from '${prefix}index.mjs'`),
    );
  }
  await Bun.write(join(vendor, 'index.d.ts'), [...modules.values()].join('\n'));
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

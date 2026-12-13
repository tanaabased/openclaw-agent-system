import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// A checkout sync keeps the bundle under dist/ and the assets at the plugin root.
// A packaged install puts codex/ beside the assets, even if its root is named dist.
const runtime = 'codex/codex-runtime.js';
const checkoutBundle =
  import.meta.url.endsWith(`/dist/${runtime}`) &&
  !existsSync(new URL('../.codex-plugin/plugin.json', import.meta.url));

export const codexPackageRoot = fileURLToPath(
  new URL(checkoutBundle ? '../../' : '../', import.meta.url),
);

// A full checkout can contain both manifests. Use the hook's actual plugin root.
export function codexRuntimePath(pluginRoot: string) {
  return import.meta.url.endsWith(`/${runtime}`) &&
    import.meta.filename === join(realpathSync(pluginRoot), runtime)
    ? join(pluginRoot, runtime)
    : join(pluginRoot, 'dist', runtime);
}

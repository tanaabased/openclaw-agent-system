import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  bindCodexWorkspace,
  unbindCodexWorkspace,
} from '../agent/identity/codex-workspace-binding.ts';
import {
  CodexSetupError,
  inspectCodexSetup,
  installCodexSetup,
} from '../agent/lifecycle/codex-setup.ts';
import { codexOpCredential } from '../credentials/codex-op.ts';
import { browserEnrollment } from '../credentials/codex-op-browser.ts';
import { spawnSync } from 'node:child_process';
import { Readable } from 'node:stream';
import OpCredentialInput from '../credentials/op-input.ts';
import { opFixture } from './codex-op-process-fixture.ts';

function enrollmentBody(html: string, action: string, token?: string) {
  const revision = /name="revision" value="(\d+)"/u.exec(html)?.[1];
  assert.ok(revision, 'enrollment actions are available');
  const body = new URLSearchParams({ revision, action });
  if (token !== undefined) body.set('token', token);
  return body;
}

function submitEnrollment(url: string, html: string, action: string, token?: string) {
  return fetch(url, {
    method: 'POST',
    headers: { origin: new URL(url).origin },
    body: enrollmentBody(html, action, token),
  });
}

describe('standalone codex 1password enrollment', () => {
  let root: string;
  let data: string;
  let workspace: string;
  const entries = new Map<string, string>();
  const op = opFixture(entries);
  function verifyRestart(scope: 'binding' | 'installation') {
    const check = spawnSync(
      process.execPath,
      ['--import', 'tsx', 'test/codex-op-process-fixture.ts', data, scope],
      {
        encoding: 'utf8',
        input: JSON.stringify([...entries]),
      },
    );
    assert.equal(check.status, 0, check.stderr);
    assert.equal(check.stdout, '');
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'codex-op-'));
    workspace = join(root, 'workspace');
    data = join(root, 'data');
    await mkdir(workspace);
    entries.clear();
  });
  afterEach(async () => rm(root, { recursive: true, force: true }));

  async function bind(environment: string) {
    await writeFile(
      join(workspace, 'agent.yaml'),
      'schema-version: 1\nagent: {id: example}\n' + environment,
    );
    await bindCodexWorkspace(data, workspace);
  }

  it('checks declarations for doctor and install and reuses only the enrolled binding', async () => {
    await bind('environment: {set: {LITERAL: "op://private/item/password"}}');
    assert.equal(await codexOpCredential(data, 'binding', op), undefined);
    const declaration = 'environment: {set: {PRIVATE: {from-op: "op://private/item/password"}}}';
    await bind(`${declaration}
setup-agent:
  steps:
    - id: codex-config
      runtimes: [codex]
      check: test -f .codex-config-ready
      apply: touch .codex-config-ready
`);
    const options = { op, baseEnvironment: { HOME: root, PATH: '/usr/bin:/bin' } };
    const doctor = () => inspectCodexSetup(data, undefined, options);
    const before = await doctor();
    assert.ok(before.findings.some((f) => f.code === 'codex-op-binding-missing'));
    assert.equal(before.findings.find((f) => f.stepId === 'codex-config')?.status, 'drift');
    await assert.rejects(installCodexSetup(data, undefined, options), (error: unknown) => {
      assert.ok(error instanceof CodexSetupError);
      assert.equal(error.code, 'codex-op-binding-missing');
      assert.ok(
        error.partialInstall?.outcomes.some(
          ({ stepId, code }) => stepId === 'codex-config' && code === 'setup-applied',
        ),
      );
      return true;
    });
    const after = await doctor();
    assert.ok(after.findings.some((f) => f.code === 'codex-op-binding-missing'));
    assert.equal(after.findings.find((f) => f.stepId === 'codex-config')?.status, 'healthy');
    assert.equal(entries.size, 0);
    const credential = (await codexOpCredential(data, 'binding', op))!;
    assert.equal((await credential.enroll()).status, 'healthy');
    verifyRestart('binding');
    const fresh = (await codexOpCredential(data, 'binding', op))!;
    const reports = JSON.stringify([
      await doctor(),
      await installCodexSetup(data, undefined, options),
    ]);
    assert.match(reports, /codex-op-binding-ready/u);
    assert.doesNotMatch(reports, /fixture-token|fixture-private-value/u);
    for (const id of entries.keys()) entries.set(id, 'rejected-token');
    assert.equal((await fresh.inspect()).code, 'codex-op-binding-rejected');
    assert.equal((await fresh.enroll()).status, 'healthy');
    await unbindCodexWorkspace(data);
    await bind(declaration);
    assert.equal(
      (await (await codexOpCredential(data, 'binding', op))!.inspect()).code,
      'codex-op-binding-missing',
    );
    await assert.rejects(fresh.resolve('PRIVATE'), /changed/u);
  });

  it('validates explicit noninteractive input before replacing a bound credential', async () => {
    await bind('environment: {set: {PRIVATE: {from-op: "op://private/item/password"}}}');
    const input = new OpCredentialInput({
      hostEnvironment: {
        OP_SERVICE_ACCOUNT_TOKEN: 'fixture-token',
        OTHER_OP_TOKEN: 'rejected-token',
      },
      input: Readable.from(['fixture-token\n']),
      output: process.stderr,
    });
    const credential = (await codexOpCredential(data, 'binding', { ...op, input }))!;
    assert.equal((await credential.set('environment')).code, 'codex-op-binding-ready');
    const saved = [...entries];
    const rejected = await credential.set('environment', 'OTHER_OP_TOKEN');
    assert.equal(rejected.code, 'codex-op-binding-rejected');
    assert.doesNotMatch(JSON.stringify(rejected), /fixture-token|rejected-token/u);
    assert.deepEqual([...entries], saved);
    assert.equal((await credential.set('stdin')).code, 'codex-op-binding-ready');
    verifyRestart('binding');
  });

  it('should export resolved values through standalone install using the enrolled binding', async () => {
    await writeFile(join(workspace, 'shell.env'), 'DB_PASSWORD=dotenv-value\n');
    await bind(`environment:
  dotenv: shell.env
  op: shared-id
  set:
    DB_PASSWORD: set-value
    PRIVATE: {from-op: 'op://private/item/password'}
  export:
    variables: [DB_PASSWORD]
    path: export.sh
`);
    const options = {
      op,
      baseEnvironment: { HOME: root, OP_SERVICE_ACCOUNT_TOKEN: 'fixture-token' },
    };
    const path = join(await realpath(workspace), 'export.sh');
    const before = await inspectCodexSetup(data, undefined, options);
    assert.ok(before.findings.some(({ code }) => code === 'environment-export-missing'));
    await assert.rejects(installCodexSetup(data, undefined, options), {
      code: 'codex-op-binding-missing',
    });
    await assert.rejects(access(path), { code: 'ENOENT' });

    const credential = (await codexOpCredential(data, 'binding', op))!;
    assert.equal((await credential.enroll()).status, 'healthy');
    const installed = await installCodexSetup(data, undefined, options);
    assert.ok(
      installed.outcomes.some(
        ({ code, message }) => code === 'environment-export-created' && message === path,
      ),
    );
    const child = spawnSync(
      '/bin/bash',
      [
        '--noprofile',
        '--norc',
        '-ec',
        '. "$1"; "$2" -e \'console.log(JSON.stringify([process.env.DB_PASSWORD, process.env.PRIVATE, process.env.OP_SERVICE_ACCOUNT_TOKEN]))\'',
        'bash',
        path,
        process.execPath,
      ],
      { env: {}, encoding: 'utf8' },
    );
    assert.equal(child.status, 0, child.stderr);
    assert.deepEqual(JSON.parse(child.stdout), ['fixture-shared-value', null, null]);
    const after = await inspectCodexSetup(data, undefined, options);
    assert.ok(after.findings.some(({ code }) => code === 'environment-export-ready'));
    assert.doesNotMatch(
      JSON.stringify([installed, after]),
      /fixture-(?:token|private-value|shared-value)/u,
    );

    const snapshot = await readFile(path, 'utf8');
    assert.doesNotMatch(snapshot, /fixture-(?:token|private-value)|dotenv-value|set-value/u);
    entries.clear();
    await assert.rejects(installCodexSetup(data, undefined, options), {
      code: 'codex-op-binding-missing',
    });
    assert.equal(await readFile(path, 'utf8'), snapshot);
  });

  it('connects through the local page and verifies stored access before continuing install', async () => {
    await bind(
      'environment: {op: [shared-id], set: {PRIVATE: {from-op: "op://private/item/password"}}}',
    );
    const credential = (await codexOpCredential(data, 'binding', op))!;
    const options = { op, baseEnvironment: { HOME: root, PATH: '/usr/bin:/bin' } };
    for (const action of ['save', 'import']) {
      entries.clear();
      const opened = Promise.withResolvers<string>();
      const env = action === 'import' ? { OP_SERVICE_ACCOUNT_TOKEN: 'fixture-token' } : {};
      const completed = credential.enrollInBrowser(opened.resolve, env);
      const url = await Promise.race([
        opened.promise,
        completed.then((finding) => assert.fail(finding.code)),
      ]);
      const page = await fetch(url);
      assert.equal(page.headers.get('cache-control'), 'no-store');
      const html = await page.text();
      const nonce = /<script nonce="([^"]+)"/u.exec(html)?.[1];
      assert.ok(nonce);
      assert.ok(
        page.headers.get('content-security-policy')?.includes(`script-src 'nonce-${nonce}'`),
      );
      assert.ok(
        html.includes(workspace) &&
          html.includes('shared-id') &&
          html.includes('op://private/item/password'),
      );
      assert.equal(html.includes('value="import"'), action === 'import');
      assert.doesNotMatch(html + url, /fixture-token|fixture-(private|shared)-value/u);
      const body = enrollmentBody(html, action, action === 'save' ? 'fixture-token' : undefined);
      assert.equal(
        (await fetch(url, { method: 'POST', headers: { origin: 'https://other.invalid' }, body }))
          .status,
        403,
      );
      assert.equal(entries.size, 0);
      let entry = html;
      if (action === 'save') {
        for (const token of ['', 'invalid\0input']) {
          const invalid = await submitEnrollment(url, entry, 'save', token);
          assert.equal(invalid.status, 400);
          entry = await invalid.text();
          assert.match(entry, /role="alert".*Enter a valid service account token/u);
        }
        const failed = await submitEnrollment(url, entry, 'save', 'rejected-token');
        assert.equal(failed.status, 200);
        const screen = await failed.text();
        assert.match(screen, /Token rejected/u);
        assert.match(screen, /Enter token again/u);
        assert.doesNotMatch(screen, /rejected-token/u);
        assert.equal(entries.size, 0);
        const retry = await submitEnrollment(url, screen, 'retry');
        assert.equal(retry.status, 200);
        const blank = await retry.text();
        assert.match(blank, /name="token" type="password" autocomplete="off" required>/u);
        assert.equal((await submitEnrollment(url, entry, 'save', 'fixture-token')).status, 409);
        entry = blank;
      }
      const result = await submitEnrollment(
        url,
        entry,
        action,
        action === 'save' ? 'fixture-token' : undefined,
      );
      assert.equal(result.status, 200);
      assert.equal((await completed).code, 'codex-op-binding-ready');
      verifyRestart('binding');
      await installCodexSetup(data, undefined, options);
      const doctor = await inspectCodexSetup(data, undefined, options);
      assert.ok(doctor.findings.some((f) => f.code === 'codex-op-binding-ready'));
      const screen = await result.text();
      assert.match(screen, /<h1>1Password connected<\/h1>/u);
      assert.doesNotMatch(
        screen + JSON.stringify(doctor),
        /fixture-token|fixture-(private|shared)-value/u,
      );
    }
    assert.equal(
      (await credential.enrollInBrowser(() => assert.fail('already enrolled'))).status,
      'healthy',
    );
  });

  it('keeps the prior credential on cancellation and rejected import', async () => {
    await bind('environment: {op: [shared-id]}');
    const credential = (await codexOpCredential(data, 'binding', op))!;
    await credential.enroll();
    const [id] = entries.keys();
    entries.set(id!, 'old-rejected');
    const opened = Promise.withResolvers<string>();
    const completed = credential.enrollInBrowser(opened.resolve, {
      OP_SERVICE_ACCOUNT_TOKEN: 'invalid-candidate',
    });
    const url = await Promise.race([
      opened.promise,
      completed.then((finding) => assert.fail(finding.code)),
    ]);
    const entry = await (await fetch(url)).text();
    const rejected = await (await submitEnrollment(url, entry, 'import')).text();
    assert.match(rejected, /Token rejected/u);
    const retry = await (await submitEnrollment(url, rejected, 'retry')).text();
    const cancelled = await (await submitEnrollment(url, retry, 'cancel')).text();
    assert.match(cancelled, /Connection cancelled/u);
    assert.match(cancelled, /Enter token again/u);
    assert.match(cancelled, /Finish and return to chat/u);
    const newEntry = await (await submitEnrollment(url, cancelled, 'retry')).text();
    assert.match(newEntry, /name="token" type="password" autocomplete="off" required>/u);
    assert.equal((await submitEnrollment(url, cancelled, 'finish')).status, 409);
    const readyToFinish = await (await submitEnrollment(url, newEntry, 'cancel')).text();
    const finished = await (await submitEnrollment(url, readyToFinish, 'finish')).text();
    assert.match(finished, /Enrollment finished/u);
    assert.doesNotMatch(finished, /Enter token again/u);
    const finding = await completed;
    assert.equal(finding.code, 'op-credential-input-cancelled');
    assert.doesNotMatch(
      rejected + cancelled + finished + JSON.stringify(finding),
      /invalid-candidate|old-rejected|fixture-token/u,
    );
    assert.equal(entries.get(id!), 'old-rejected');
    await assert.rejects(fetch(url));
  });

  it('distinguishes confirmed failures from stored access after uncertain writes', async () => {
    await bind('environment: {op: [shared-id]}');
    for (const scenario of [
      { failure: 'access', title: 'More access needed', writes: 0, retry: true },
      { failure: 'verification', title: 'Access could not be verified', writes: 0, retry: true },
      { failure: 'refused', title: 'Token could not be saved', writes: 1, retry: true },
      { failure: 'missing', title: 'No stored credential found', writes: 1, retry: true },
      { failure: 'rejected', title: 'Stored credential rejected', writes: 1, retry: true },
      { failure: 'inconclusive', title: 'Save could not be confirmed', writes: 1, retry: false },
      { failure: 'working', title: '1Password connected', writes: 1, retry: false },
    ]) {
      let writes = 0;
      let readAfterWrite = false;
      entries.clear();
      const fixtureStore = op.store!;
      const credential = (await codexOpCredential(data, 'binding', {
        ...op,
        store: {
          ...fixtureStore,
          async write(key, token) {
            writes += 1;
            if (scenario.failure === 'working') await fixtureStore.write(key, token);
            return {
              status: 'unavailable',
              code:
                scenario.failure === 'refused'
                  ? 'credential-keychain-write-failed'
                  : 'credential-keychain-write-uncertain',
              message: 'fixture-private-error',
            };
          },
          async read(key) {
            if (writes) {
              readAfterWrite = true;
              if (scenario.failure === 'rejected')
                return { status: 'found', value: 'old-rejected' };
              if (scenario.failure === 'inconclusive')
                return { status: 'unavailable', code: 'locked', message: 'fixture-private-error' };
            }
            return fixtureStore.read(key);
          },
        },
        async createClient(...args) {
          const client = await op.createClient!(...args);
          if (scenario.failure !== 'access' && scenario.failure !== 'verification') return client;
          return {
            ...client,
            async getVariables() {
              throw Object.assign(new Error('fixture-private-error'), {
                httpStatus: scenario.failure === 'access' ? 403 : 503,
              });
            },
          };
        },
      }))!;
      const opened = Promise.withResolvers<string>();
      const completed = credential.enrollInBrowser(opened.resolve);
      const url = await Promise.race([opened.promise, completed.then((f) => assert.fail(f.code))]);
      const html = await (await fetch(url)).text();
      const screen = await (await submitEnrollment(url, html, 'save', 'fixture-token')).text();
      assert.ok(screen.includes(`<h1>${scenario.title}</h1>`));
      assert.equal(screen.includes('Enter token again'), scenario.retry);
      assert.doesNotMatch(screen, /fixture-token|old-rejected|fixture-private-error/u);
      assert.equal(readAfterWrite, writes > 0 && scenario.failure !== 'refused');
      if (scenario.retry) {
        const entry = await (await submitEnrollment(url, screen, 'retry')).text();
        const cancelled = await (await submitEnrollment(url, entry, 'cancel')).text();
        await submitEnrollment(url, cancelled, 'finish');
      }
      const finding = await completed;
      assert.equal(finding.status, scenario.failure === 'working' ? 'healthy' : 'blocked');
      assert.equal(writes, scenario.writes);
    }
  });

  it('keeps one submission in flight and refuses a duplicate and cancellation', async () => {
    const opened = Promise.withResolvers<string>();
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    let saves = 0;
    const completed = browserEnrollment({
      label: 'workspace <fixture>',
      requirements: { environmentIds: [], secrets: [] },
      onReady: opened.resolve,
      async save() {
        saves += 1;
        started.resolve();
        await finish.promise;
        return {
          screen: 'connected',
          finding: {
            component: 'credentials',
            status: 'healthy',
            code: 'fixture-ready',
            message: 'ready',
          },
        };
      },
    });
    const url = await Promise.race([opened.promise, completed.then((f) => assert.fail(f.code))]);
    const entry = await (await fetch(url)).text();
    const post = (action: string) => submitEnrollment(url, entry, action, 'fixture-token');
    const first = post('save');
    try {
      await started.promise;
      const responses = await Promise.all([post('save'), post('cancel')]);
      for (const response of responses) {
        assert.equal(response.status, 409);
        const screen = await response.text();
        assert.match(screen, /workspace &lt;fixture&gt;/u);
        assert.doesNotMatch(screen, /fixture-token/u);
      }
      assert.equal(saves, 1);
    } finally {
      finish.resolve();
    }
    assert.match(await (await first).text(), /<h1>1Password connected<\/h1>/u);
    assert.equal((await completed).code, 'fixture-ready');
  });

  it('expires the original link even when the operator reopens token entry', async () => {
    const opened = Promise.withResolvers<string>();
    const completed = browserEnrollment({
      label: 'workspace',
      requirements: { environmentIds: [], secrets: [] },
      onReady: opened.resolve,
      timeoutMs: 500,
      save: () => assert.fail('unexpected save'),
    });
    const url = await Promise.race([opened.promise, completed.then((f) => assert.fail(f.code))]);
    const entry = await (await fetch(url)).text();
    const cancelled = await (await submitEnrollment(url, entry, 'cancel')).text();
    const retry = await submitEnrollment(url, cancelled, 'retry');
    assert.equal(retry.status, 200);
    const retryEntry = await retry.text();
    assert.equal((await completed).code, 'op-credential-input-expired');
    await assert.rejects(submitEnrollment(url, retryEntry, 'save', 'fixture-token'));
  });

  it('keeps the installation source usable after the original binding and private token are removed', async () => {
    await bind('environment: {op: [shared-id]}');
    await mkdir(join(data, 'instance'), { mode: 0o700 });
    const config = join(data, 'instance', 'config.json');
    await writeFile(
      config,
      JSON.stringify({ onePassword: { environmentId: 'shared-id', variable: 'DB_PASSWORD' } }),
      { mode: 0o600 },
    );
    const bound = (await codexOpCredential(data, 'binding', op))!;
    assert.equal((await bound.enroll()).status, 'healthy');
    const [privateKey] = entries.keys();
    const installation = (await codexOpCredential(data, 'installation', op))!;
    assert.equal((await installation.inspect()).code, 'codex-op-installation-missing');
    const missingVariable = (await codexOpCredential(data, 'installation', {
      ...op,
      createClient: async (...args) => ({
        ...(await op.createClient!(...args)),
        getVariables: async () => ({ variables: [] }),
      }),
    }))!;
    assert.equal((await missingVariable.enroll()).code, 'codex-op-installation-inaccessible');
    assert.equal(entries.size, 1);
    assert.equal((await installation.enroll()).status, 'healthy');
    entries.delete(privateKey!);
    await unbindCodexWorkspace(data);
    const restarted = (await codexOpCredential(data, 'installation', op))!;
    verifyRestart('installation');
    await assert.rejects(restarted.resolve('UNDECLARED'), /undeclared/i);
    assert.doesNotMatch(await readFile(config, 'utf8'), /fixture-token|fixture-shared-value/u);
  });

  it('validates the candidate and rechecks the binding before storing it', async () => {
    await bind('environment: {op: [shared-id]}');
    const rejected = (await codexOpCredential(data, 'binding', {
      ...op,
      input: { read: async () => ({ status: 'read', source: 'prompt', token: 'invalid' }) },
    }))!;
    assert.equal((await rejected.enroll()).code, 'codex-op-binding-rejected');
    assert.equal(entries.size, 0);
    const stale = (await codexOpCredential(data, 'binding', {
      ...op,
      createClient: async (...args) => {
        await unbindCodexWorkspace(data);
        return op.createClient!(...args);
      },
    }))!;
    await assert.rejects(stale.enroll(), /binding/i);
    assert.equal(entries.size, 0);
  });

  it('leaves unavailable stores and cancelled enrollment untouched', async () => {
    await bind('environment: {op: [shared-id]}');
    const unavailable = (await codexOpCredential(data, 'binding', {
      ...op,
      store: {
        ...op.store!,
        read: async () => ({ status: 'unavailable', code: 'locked', message: 'locked' }),
      },
      input: {
        read: async () => {
          throw new Error('unexpected prompt');
        },
      },
    }))!;
    assert.equal((await unavailable.enroll()).code, 'codex-op-binding-inaccessible');
    const cancelled = (await codexOpCredential(data, 'binding', {
      ...op,
      input: {
        read: async () => ({
          status: 'invalid',
          code: 'op-credential-input-cancelled',
          message: 'cancelled',
        }),
      },
    }))!;
    assert.equal((await cancelled.enroll()).code, 'op-credential-input-cancelled');
    assert.equal(entries.size, 0);
  });
});

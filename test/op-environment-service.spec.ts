import { providerDiagnostic } from '../utils/provider-diagnostic.ts';
import assert from 'node:assert/strict';

import OpEnvironmentService from '../environment/op-service.ts';
import OpCredentialService from '../credentials/op-service.ts';
import KeychainCredentialStore from '../credentials/keychain-store.ts';

describe('environment/op-service', () => {
  it('should overlap two reads, deduplicate references and preserve declaration order', async () => {
    const gate = Promise.withResolvers<void>();
    const calls: string[] = [];
    const service = new OpEnvironmentService({
      createClient: async () => ({
        async resolveSecret(reference) {
          calls.push(reference);
          await gate.promise;
          return 'synthetic-secret';
        },
        async getVariables(id) {
          calls.push(id);
          return { variables: [{ name: 'KEY', value: id, masked: false }] };
        },
      }),
      credentialService: {
        async resolveServiceAccountToken() {
          return {
            status: 'resolved',
            source: { id: 'file', type: 'store' },
            token: 'test-token',
          } as const;
        },
      },
      integrationVersion: 'test',
    });
    const pending = service.load('data', {
      environmentIds: ['first', 'second', 'second', 'first'],
      secrets: [{ name: 'KEY', reference: 'op://test/private/value' }],
    });
    await new Promise<void>((done) => setImmediate(done));
    gate.resolve();
    assert.deepEqual(calls, ['op://test/private/value', 'first']);
    const result = await pending;
    assert.equal(result.status, 'loaded');
    assert.deepEqual(calls, ['op://test/private/value', 'first', 'second']);
    assert.deepEqual(
      result.sources.map((source) => source.values.KEY),
      ['first', 'second', 'second', 'first'],
    );
  });

  it('should redact concurrent values and stop after the failing pair', async () => {
    const service = new OpEnvironmentService({
      createClient: async () => ({
        async resolveSecret() {
          throw new Error('HTTP 403: denied synthetic-private-value');
        },
        async getVariables(id) {
          assert.equal(id, 'first');
          return { variables: [{ name: 'KEY', value: 'synthetic-private-value', masked: true }] };
        },
      }),
      credentialService: {
        async resolveServiceAccountToken() {
          return {
            status: 'resolved',
            source: { id: 'file', type: 'store' },
            token: 'test-token',
          } as const;
        },
      },
      integrationVersion: 'test',
    });
    const result = await service.load('data', {
      environmentIds: ['first', 'second'],
      secrets: [{ name: 'KEY', reference: 'op://test/private/value' }],
    });
    assert.equal(result.status, 'invalid');
    assert.equal(result.diagnostics[0]?.code, 'op-secret-unavailable');
    assert.doesNotMatch(JSON.stringify(result), /synthetic-private-value/u);
    assert.equal(service.status().counts.resourceReads, 2);
  });

  it('should remain lazy when no op resources are declared', async () => {
    let credentialCalls = 0;
    let clientCalls = 0;
    const service = new OpEnvironmentService({
      createClient: async () => {
        clientCalls += 1;
        throw new Error('not expected');
      },
      credentialService: {
        async resolveServiceAccountToken() {
          credentialCalls += 1;
          return {
            status: 'resolved',
            source: { id: 'process-environment', type: 'environment' },
            token: 'private-token',
          } as const;
        },
      },
      integrationVersion: 'test',
    });

    assert.deepEqual(await service.load('data', { environmentIds: [], secrets: [] }), {
      status: 'loaded',
      set: { sensitiveNames: [], values: {} },
      sources: [],
    });
    assert.equal(credentialCalls, 0);
    assert.equal(clientCalls, 0);
  });

  it('should report a value-free diagnostic when no credential is available', async () => {
    const service = new OpEnvironmentService({
      credentialService: {
        async resolveServiceAccountToken() {
          return { status: 'missing' } as const;
        },
      },
      integrationVersion: 'test',
    });

    assert.deepEqual(
      await service.load('data', { environmentIds: ['private-environment-id'], secrets: [] }),
      {
        status: 'invalid',
        diagnostics: [
          {
            code: 'op-credential-missing',
            providerDiagnostic: providerDiagnostic(
              '1password',
              'credential-resolve',
              'missing-credential',
              {
                providerMessage:
                  'Local bootstrap credential resolution: missing. No 1Password request was made.',
              },
            ),
            fieldPath: '/environment',
            message: 'OP resource resolution requires an available service-account credential.',
            severity: 'error',
          },
        ],
      },
    );
  });

  it('should expose local bootstrap failure evidence before contacting 1password', async () => {
    const credentialService = new OpCredentialService({
      hostEnvironment: {},
      stores: [
        new KeychainCredentialStore({
          platform: 'darwin',
          loadKeychain: async () => {
            throw Object.assign(new Error('private-token'), { code: 'EPERM' });
          },
        }),
        {
          id: 'file',
          async read() {
            return { status: 'missing' as const };
          },
          async write() {
            throw new Error('unexpected write');
          },
          async remove() {
            throw new Error('unexpected removal');
          },
        },
      ],
    });
    let contactedProvider = false;
    const service = new OpEnvironmentService({
      credentialService,
      integrationVersion: 'test',
      createClient: async () => {
        contactedProvider = true;
        throw new Error('unexpected provider call');
      },
    });
    const result = await service.load('data', {
      environmentIds: ['private-environment-id'],
      secrets: [],
    });
    assert.equal(result.status, 'invalid');
    assert.equal(contactedProvider, false);
    assert.ok(result.status === 'invalid');
    assert.equal(result.diagnostics[0]?.code, 'credential-keychain-unavailable');
    const evidence = result.diagnostics[0]?.providerDiagnostic;
    assert.equal(evidence?.operation, 'credential-resolve');
    assert.match(evidence?.providerMessage ?? '', /bootstrap.*unavailable/u);
    assert.match(evidence?.providerMessage ?? '', /EPERM/u);
    assert.match(evidence?.providerMessage ?? '', /file.*missing/u);
    assert.doesNotMatch(JSON.stringify(result), /private-token|private-environment-id/u);
  });

  it('should hide credential-provider failures', async () => {
    const service = new OpEnvironmentService({
      credentialService: {
        async resolveServiceAccountToken() {
          throw new Error('private-provider-error');
        },
      },
      integrationVersion: 'test',
    });

    const result = await service.load('data', {
      environmentIds: ['private-environment-id'],
      secrets: [],
    });

    assert.equal(result.status, 'invalid');
    assert.equal(JSON.stringify(result).includes('private-provider-error'), false);
    assert.equal(JSON.stringify(result).includes('private-environment-id'), false);
  });

  it('should load ordered sources through one authenticated sdk client', async () => {
    const clientInputs: Array<{ integrationVersion: string; token: string }> = [];
    const environmentCalls: string[] = [];
    const service = new OpEnvironmentService({
      createClient: async (token, integrationVersion) => {
        clientInputs.push({ integrationVersion, token });
        return {
          async getVariables(environmentId) {
            environmentCalls.push(environmentId);
            return {
              variables:
                environmentId === 'env-team'
                  ? [
                      { masked: false, name: 'PUBLIC_VALUE', value: 'team-public' },
                      { masked: true, name: 'PRIVATE_VALUE', value: 'team-private' },
                    ]
                  : [{ masked: true, name: 'PRIVATE_VALUE', value: 'agent-private' }],
            };
          },
          async resolveSecret() {
            throw new Error('not expected');
          },
        };
      },
      credentialService: {
        async resolveServiceAccountToken(agentId) {
          assert.equal(agentId, 'data');
          return {
            status: 'resolved',
            source: { id: 'file', type: 'store' },
            token: 'private-token',
          } as const;
        },
      },
      integrationVersion: '1.2.3',
    });

    assert.deepEqual(
      await service.load('data', { environmentIds: ['env-team', 'env-agent'], secrets: [] }),
      {
        status: 'loaded',
        set: { sensitiveNames: [], values: {} },
        sources: [
          {
            source: 'environment.op[0]',
            sensitiveNames: ['PRIVATE_VALUE'],
            values: { PUBLIC_VALUE: 'team-public', PRIVATE_VALUE: 'team-private' },
          },
          {
            source: 'environment.op[1]',
            sensitiveNames: ['PRIVATE_VALUE'],
            values: { PRIVATE_VALUE: 'agent-private' },
          },
        ],
      },
    );
    assert.deepEqual(clientInputs, [{ integrationVersion: '1.2.3', token: 'private-token' }]);
    assert.deepEqual(environmentCalls, ['env-team', 'env-agent']);
  });

  it('should retain sdk errors while redacting environment ids', async () => {
    const service = new OpEnvironmentService({
      createClient: async () => ({
        async getVariables() {
          throw new Error('HTTP 503: unavailable for private-environment-id');
        },
        async resolveSecret() {
          throw new Error('not expected');
        },
      }),
      credentialService: {
        async resolveServiceAccountToken() {
          return {
            status: 'resolved',
            source: { id: 'file', type: 'store' },
            token: 'private-token',
          } as const;
        },
      },
      integrationVersion: 'test',
    });

    const result = await service.load('data', {
      environmentIds: ['private-environment-id'],
      secrets: [],
    });

    assert.equal(result.status, 'invalid');
    assert.match(JSON.stringify(result), /HTTP 503: unavailable for \[redacted\]/u);
    assert.equal(JSON.stringify(result).includes('private-environment-id'), false);
  });

  it('should reject invalid and duplicate variable names without exposing values', async () => {
    for (const variables of [
      [{ masked: true, name: 'not-valid', value: 'private-value' }],
      [
        { masked: true, name: 'DUPLICATE', value: 'private-one' },
        { masked: false, name: 'DUPLICATE', value: 'private-two' },
      ],
    ]) {
      const service = new OpEnvironmentService({
        createClient: async () => ({
          async getVariables() {
            return { variables };
          },
          async resolveSecret() {
            throw new Error('not expected');
          },
        }),
        credentialService: {
          async resolveServiceAccountToken() {
            return {
              status: 'resolved',
              source: { id: 'file', type: 'store' },
              token: 'private-token',
            } as const;
          },
        },
        integrationVersion: 'test',
      });

      const result = await service.load('data', {
        environmentIds: ['environment-id'],
        secrets: [],
      });
      assert.equal(result.status, 'invalid');
      assert.equal(JSON.stringify(result).includes('private-'), false);
    }
  });

  it('should validate every declared environment without returning values or ids', async () => {
    const calls: string[] = [];
    const service = new OpEnvironmentService({
      createClient: async () => ({
        async getVariables(environmentId) {
          calls.push(environmentId);
          return { variables: [{ masked: true, name: 'SECRET', value: 'private-value' }] };
        },
        async resolveSecret() {
          throw new Error('not expected');
        },
      }),
      credentialService: {
        async resolveServiceAccountToken(agentId, options) {
          assert.equal(agentId, 'data');
          assert.deepEqual(options, { storeId: 'file', allowEnvironmentFallback: false });
          return {
            status: 'resolved',
            source: { id: 'file', type: 'store' },
            token: 'private-token',
          } as const;
        },
      },
      integrationVersion: 'test',
    });

    assert.deepEqual(
      await service.validate(
        'data',
        { environmentIds: ['private-one', 'private-two'], secrets: [] },
        {
          storeId: 'file',
          allowEnvironmentFallback: false,
        },
      ),
      {
        status: 'valid',
        environmentCount: 2,
        secretCount: 0,
        source: { id: 'file', type: 'store' },
      },
    );
    assert.deepEqual(calls, ['private-one', 'private-two']);
  });

  it('should validate a candidate token before storage', async () => {
    const tokens: string[] = [];
    const service = new OpEnvironmentService({
      createClient: async (token) => {
        tokens.push(token);
        return {
          async getVariables() {
            return { variables: [] };
          },
          async resolveSecret() {
            throw new Error('not expected');
          },
        };
      },
      credentialService: {
        async resolveServiceAccountToken() {
          return { status: 'missing' } as const;
        },
      },
      integrationVersion: 'test',
    });

    assert.deepEqual(
      await service.validateToken('private-candidate', {
        environmentIds: ['private-id'],
        secrets: [],
      }),
      {
        status: 'valid',
        environmentCount: 1,
        secretCount: 0,
      },
    );
    assert.deepEqual(tokens, ['private-candidate']);
  });

  it('should redact candidate credentials and resource values from provider failures', async () => {
    const token = 'synthetic-secret-value';
    const resourceId = 'synthetic-resource-value';
    const service = new OpEnvironmentService({
      createClient: async (candidate) => {
        throw new Error(`provider rejected ${candidate} for ${resourceId}`);
      },
      credentialService: {
        async resolveServiceAccountToken() {
          return { status: 'missing' } as const;
        },
      },
      integrationVersion: 'test',
    });

    const result = await service.validateToken(token, {
      environmentIds: [resourceId],
      secrets: [],
    });

    assert.equal(result.status, 'invalid');
    assert.doesNotMatch(JSON.stringify(result), /synthetic-secret-value|synthetic-resource-value/u);
    if (result.status !== 'invalid') throw new Error('expected candidate validation failure');
    assert.equal(result.diagnostics[0]?.code, 'op-authentication-failed');
    assert.equal(
      result.diagnostics[0]?.providerDiagnostic?.providerMessage,
      'provider rejected [redacted] for [redacted]',
    );
  });

  it('should resolve direct secrets and environments through one authenticated sdk client', async () => {
    let clientCalls = 0;
    const calls: string[] = [];
    const service = new OpEnvironmentService({
      createClient: async () => {
        clientCalls += 1;
        return {
          async getVariables(environmentId) {
            calls.push(`environment:${environmentId}`);
            return { variables: [{ masked: false, name: 'PUBLIC', value: 'public-value' }] };
          },
          async resolveSecret(reference) {
            calls.push(`secret:${reference}`);
            return 'private-secret';
          },
        };
      },
      credentialService: {
        async resolveServiceAccountToken() {
          return {
            status: 'resolved',
            source: { id: 'file', type: 'store' },
            token: 'private-token',
          } as const;
        },
      },
      integrationVersion: 'test',
    });

    assert.deepEqual(
      await service.load('data', {
        environmentIds: ['env-id'],
        secrets: [{ name: 'SSH_KEY', reference: 'op://vault/item/private key' }],
      }),
      {
        status: 'loaded',
        set: { sensitiveNames: ['SSH_KEY'], values: { SSH_KEY: 'private-secret' } },
        sources: [
          {
            source: 'environment.op[0]',
            sensitiveNames: [],
            values: { PUBLIC: 'public-value' },
          },
        ],
      },
    );
    assert.equal(clientCalls, 1);
    assert.deepEqual(calls, ['secret:op://vault/item/private key', 'environment:env-id']);
  });

  it('should retain sdk errors while redacting direct secret references', async () => {
    const service = new OpEnvironmentService({
      createClient: async () => ({
        async getVariables() {
          throw new Error('not expected');
        },
        async resolveSecret() {
          throw new Error('HTTP 403: denied op://private-vault/private-item/private-field');
        },
      }),
      credentialService: {
        async resolveServiceAccountToken() {
          return {
            status: 'resolved',
            source: { id: 'file', type: 'store' },
            token: 'private-token',
          } as const;
        },
      },
      integrationVersion: 'test',
    });

    const result = await service.load('data', {
      environmentIds: [],
      secrets: [{ name: 'SSH_KEY', reference: 'op://private-vault/private-item/private-field' }],
    });

    assert.equal(result.status, 'invalid');
    assert.match(JSON.stringify(result), /HTTP 403: denied \[redacted\]/u);
    assert.equal(JSON.stringify(result).includes('private-vault'), false);
    assert.equal(JSON.stringify(result).includes('SSH_KEY'), true);
  });
});

import assert from 'node:assert/strict';

const fetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (url !== 'https://api.github.com/user') return fetch(url, init);
  assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer fixture-grant');
  return Response.json({ login: 'fixture-managed', node_id: 'fixture-managed' });
};

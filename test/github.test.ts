import { afterEach, expect, it } from 'bun:test';
import { HttpGitHub, MAX_REQUESTS_IN_FLIGHT } from '../src/github.js';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

it(`keeps at most ${MAX_REQUESTS_IN_FLIGHT} requests in flight, however many are asked for at once`, async () => {
  let inFlight = 0;
  let most = 0;
  let served = 0;
  globalThis.fetch = (async () => {
    inFlight++;
    most = Math.max(most, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 5));
    inFlight--;
    served++;
    const pull = { number: 1, title: 't', body: null, state: 'open', merged: false, head: { sha: 'a', ref: 'h' }, base: { ref: 'main' }, user: { login: 'pat' } };
    return new Response(JSON.stringify(pull), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;

  const github = new HttpGitHub('token', 'acme', 'shop');
  const pulls = await Promise.all(Array.from({ length: 20 }, (_unused, index) => github.getPull(index + 1)));
  expect(pulls).toHaveLength(20);
  expect(served).toBe(20);
  expect(most).toBe(MAX_REQUESTS_IN_FLIGHT);
});

it('frees a slot when a request fails', async () => {
  let calls = 0;
  globalThis.fetch = (async () => {
    calls++;
    return new Response('nope', { status: 500 });
  }) as unknown as typeof fetch;
  const github = new HttpGitHub('token', 'acme', 'shop');
  const results = await Promise.allSettled(Array.from({ length: MAX_REQUESTS_IN_FLIGHT * 2 }, () => github.getPull(1)));
  expect(results.every((result) => result.status === 'rejected')).toBe(true);
  expect(calls).toBe(MAX_REQUESTS_IN_FLIGHT * 2);
});

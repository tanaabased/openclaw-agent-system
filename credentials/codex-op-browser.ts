import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { once } from 'node:events';

import type { AgentSystemLifecycleFinding } from '../core/lifecycle-registry.ts';
import { enrollmentPage, type EnrollmentScreen } from './codex-op-page.ts';
import type { OpEnvironmentRequirements } from '../environment/op-requirements.ts';
import { isCredentialValueValid, maximumCredentialBytes } from './types.ts';

export interface EnrollmentOutcome {
  finding: AgentSystemLifecycleFinding;
  screen: EnrollmentScreen;
  canRetry?: boolean;
}

interface Enrollment {
  label: string;
  requirements: OpEnvironmentRequirements;
  environmentToken?: string;
  save(token: string): Promise<EnrollmentOutcome>;
  onReady(url: string): void;
  timeoutMs?: number;
}

function respond(res: ServerResponse, code: number, text: string, html = false, nonce?: string) {
  res.writeHead(code, {
    'Content-Type': (html ? 'text/html' : 'text/plain') + '; charset=utf-8',
    'Content-Security-Policy':
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'" +
      (nonce ? `; script-src 'nonce-${nonce}'` : ''),
    'Referrer-Policy': 'same-origin',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    Connection: 'close',
  });
  res.end(text);
}

async function readForm(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 3 * maximumCredentialBytes + 128) return;
    chunks.push(chunk);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}

function stopped(code: string, message: string): AgentSystemLifecycleFinding {
  return { component: 'credentials', status: 'blocked', code, message };
}

/** Keep one Install process and one expiry across all enrollment attempts. */
export async function browserEnrollment(options: Enrollment): Promise<AgentSystemLifecycleFinding> {
  const path = '/' + randomBytes(32).toString('hex');
  const page = {
    label: options.label,
    requirements: options.requirements,
    canImport: Boolean(options.environmentToken),
  };
  const showForm = (res: ServerResponse, invalid = false) => {
    const nonce = randomBytes(18).toString('base64');
    respond(
      res,
      invalid ? 400 : 200,
      enrollmentPage(page, invalid ? 'invalid' : 'entry', revision, nonce),
      true,
      nonce,
    );
  };
  const showUsed = (res: ServerResponse) => respond(res, 409, enrollmentPage(page, 'used'), true);
  const showResult = (res: ServerResponse, outcome: EnrollmentOutcome, canRetry: boolean) =>
    respond(res, 200, enrollmentPage(page, outcome.screen, canRetry ? revision : undefined), true);
  const completed = Promise.withResolvers<AgentSystemLifecycleFinding>();
  const expired = stopped('op-credential-input-expired', 'The 1Password enrollment link expired.');
  let origin: string;
  let deadline: number;
  let revision = 0;
  let state: 'entry' | 'busy' | 'closed' | EnrollmentOutcome = 'entry';
  const isExpired = () => performance.now() >= deadline;
  const server = createServer(
    { requestTimeout: 15_000, headersTimeout: 10_000 },
    async (req, res) => {
      let submitted = false;
      try {
        if (req.url !== path || 'http://' + req.headers.host !== origin)
          return respond(res, 404, 'Link unavailable.');
        if (req.method === 'GET') {
          if (isExpired() || state === 'busy' || state === 'closed') return showUsed(res);
          return state === 'entry' ? showForm(res) : showResult(res, state, true);
        }
        if (
          req.method !== 'POST' ||
          req.headers.origin !== origin ||
          req.headers['content-type']?.split(';')[0] !== 'application/x-www-form-urlencoded'
        )
          return respond(res, 403, 'Request refused.');
        if (isExpired() || state === 'busy' || state === 'closed') return showUsed(res);
        const requestRevision = revision;
        const form = await readForm(req);
        // both queued requests and posts from old browser pages must miss the new attempt.
        if (isExpired() || requestRevision !== revision) return showUsed(res);
        if (!form) return state === 'entry' ? showForm(res, true) : showUsed(res);
        if (form.get('revision') !== String(revision)) return showUsed(res);
        const action = form.get('action');

        if (typeof state !== 'string') {
          if (action === 'retry') {
            state = 'entry';
            revision += 1;
            return showForm(res);
          }
          if (action === 'finish' && state.screen === 'cancelled') {
            const outcome = { ...state, screen: 'finished' as const };
            state = 'closed';
            revision += 1;
            showResult(res, outcome, false);
            completed.resolve(outcome.finding);
            return;
          }
          return showUsed(res);
        }

        const token = action === 'import' ? options.environmentToken : form.get('token');
        if (
          action !== 'cancel' &&
          (!(action === 'save' || action === 'import') || !token || !isCredentialValueValid(token))
        )
          return showForm(res, true);
        state = 'busy';
        revision += 1;
        submitted = true;
        const outcome: EnrollmentOutcome =
          action === 'cancel'
            ? {
                screen: 'cancelled',
                finding: stopped('op-credential-input-cancelled', 'Enrollment cancelled.'),
                canRetry: true,
              }
            : await options.save(token!);
        const canRetry = Boolean(outcome.canRetry) && !isExpired();
        state = canRetry ? outcome : 'closed';
        showResult(res, outcome, canRetry);
        if (!canRetry) completed.resolve(outcome.canRetry ? expired : outcome.finding);
      } catch {
        if (req.aborted && !submitted) return;
        if (submitted) {
          state = 'closed';
          completed.resolve(
            stopped(
              'op-credential-enrollment-incomplete',
              'Enrollment could not be confirmed. Run Doctor to check the stored credential.',
            ),
          );
        }
        if (!res.headersSent && !res.destroyed) {
          respond(res, 500, enrollmentPage(page, submitted ? 'uncertain' : 'used'), true);
        }
      }
    },
  );
  server.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
  } catch {
    return stopped(
      'op-credential-loopback-unavailable',
      'Agent System could not open a temporary port on 127.0.0.1 for enrollment.',
    );
  }
  const timeoutMs = options.timeoutMs ?? 5 * 60_000;
  deadline = performance.now() + timeoutMs;
  const timer = setTimeout(() => {
    // let an admitted save settle; expiry prevents it from opening another attempt.
    deadline = 0;
    if (state === 'busy' || state === 'closed') return;
    state = 'closed';
    revision += 1;
    server.closeAllConnections();
    completed.resolve(expired);
  }, timeoutMs);
  try {
    const address = server.address();
    if (!address || typeof address === 'string')
      throw new Error('Local enrollment is unavailable.');
    origin = 'http://127.0.0.1:' + address.port;
    options.onReady(origin + path);
    return await completed.promise;
  } finally {
    clearTimeout(timer);
    server.close();
  }
}

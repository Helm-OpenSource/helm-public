// Only the verifier from main executes. Candidate data is read through git.
import { createPublicKey, verify } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { readSettingsGateScope } from './core-gate-scope.mjs';

export const checks = [
  'Lint + Typecheck + Boundary', 'Type Check', 'Lint', 'Repo Guards',
  'Validate Environment', 'Build', 'Test', 'Public Guard Regression', 'Public Structure Smoke',
];
export const prerequisites = [
  'sidebar-navigation', 'model-egress-mysql', 'caio-access-gateway-mysql', 'caio-inference-mysql',
  'caio-context-memory-mysql', 'caio-audit-state-mysql', 'caio-attention-mysql', 'caio-goal-ledger-mysql',
];

function decode(value, limit) {
  assert.ok(typeof value === 'string' && value.length > 0 && value.length <= limit, 'Missing or oversized base64 input');
  const bytes = Buffer.from(value, 'base64');
  assert.equal(bytes.toString('base64'), value, 'Expected canonical base64');
  return bytes;
}

function requireResults(results, expected) {
  assert.ok(results && typeof results === 'object' && !Array.isArray(results), 'Expected check results');
  assert.deepEqual(Object.keys(results).sort(), Object.keys(expected).sort(), 'Incomplete check list');
  for (const [name, status] of Object.entries(expected)) assert.equal(results[name], status, name);
}

const pass = (names) => Object.fromEntries(names.map((name) => [name, 'PASS']));

export function verifyReceipt(env, candidate) {
  const key = createPublicKey(env.RECEIPT_PUBLIC_KEY);
  assert.equal(key.asymmetricKeyType, 'ed25519');
  const payload = decode(env.RECEIPT, 32000);
  const signature = decode(env.SIGNATURE, 88);
  assert.equal(signature.length, 64);
  assert.ok(verify(null, payload, key, signature), 'Invalid Jenkins signature');
  const receipt = JSON.parse(payload.toString('utf8'));
  assert.ok(receipt.schema === 1 || receipt.schema === 2, 'Unsupported receipt schema');
  assert.equal(receipt.repository, env.GITHUB_REPOSITORY);
  assert.equal(receipt.job, 'helm-public-pr-gates');
  assert.ok(Number.isSafeInteger(receipt.build) && receipt.build > 0);
  assert.ok(Number.isSafeInteger(receipt.pr) && receipt.pr > 0);
  assert.equal(String(receipt.pr), env.PR_NUMBER);
  assert.match(candidate.head, /^[a-f0-9]{40}$/);
  assert.equal(env.GITHUB_REF, 'refs/heads/main', 'Dispatch from protected main');
  assert.equal(candidate.main, env.GITHUB_SHA, 'Unexpected verifier revision');
  assert.equal(receipt.head, candidate.head, 'PR head moved');
  assert.equal(receipt.base, candidate.base, 'PR base moved');
  assert.equal(candidate.base, candidate.main, 'Expected a candidate against current main');
  assert.ok(receipt.tested === candidate.merge ||
    (receipt.tested === candidate.head && candidate.sameTree), 'Tested commit does not cover the merge result');
  requireResults(receipt.checks, pass(checks));
  if (receipt.schema === 1) {
    requireResults(receipt.prerequisites, pass(prerequisites));
  } else {
    assert.ok(candidate.settingsScope?.length, 'Candidate is outside the settings scope');
    assert.deepEqual(receipt.scope, candidate.settingsScope, 'Receipt scope differs from the merge diff');
    requireResults(receipt.prerequisites, {
      ...Object.fromEntries(prerequisites.map((name) => [name, name === 'sidebar-navigation' ? 'PASS' : 'N/A'])),
      ...pass(candidate.settingsScope.map((name) => `settings-${name}`)),
      ...(candidate.settingsScope.includes('members') ? { 'settings-member-browser': 'PASS' } : {}),
    });
  }
  return receipt;
}

function revision(directory, ref) {
  return execFileSync('git', ['-C', directory, 'rev-parse', '--verify', ref], { encoding: 'utf8' }).trim();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const candidate = {
    merge: revision('candidate', 'HEAD'),
    base: revision('candidate', 'HEAD^1'),
    head: revision('candidate', 'HEAD^2'),
    main: revision('.', 'HEAD'),
    sameTree: revision('candidate', 'HEAD^{tree}') === revision('candidate', 'HEAD^2^{tree}'),
  };
  candidate.settingsScope = readSettingsGateScope('candidate', candidate.base, candidate.merge);
  const { pr, build, base, head, tested } = verifyReceipt(process.env, candidate);
  const verified = { pr, build, base, head, tested, merge: candidate.merge, checks };
  appendFileSync(process.env.GITHUB_OUTPUT, 'verified=' + JSON.stringify(verified) + '\n');
  console.log('Verified all required checks for PR %d at %s, build %d', pr, head, build);
}

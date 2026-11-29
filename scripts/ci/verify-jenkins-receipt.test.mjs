import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import test from 'node:test';
import { checks, prerequisites, verifyReceipt } from './verify-jenkins-receipt.mjs';
import { settingsGateScope } from './core-gate-scope.mjs';

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const candidate = { base: 'a'.repeat(40), main: 'a'.repeat(40), head: 'b'.repeat(40), merge: 'c'.repeat(40), sameTree: false };
const passed = (names) => Object.fromEntries(names.map((name) => [name, 'PASS']));
const good = {
  schema: 1, repository: 'example/core', job: 'helm-public-pr-gates', pr: 42, build: 7,
  head: candidate.head, base: candidate.base, tested: candidate.merge,
  checks: passed(checks), prerequisites: passed(prerequisites),
};

function dispatch(receipt = good) {
  const bytes = Buffer.from(JSON.stringify(receipt));
  return {
    RECEIPT: bytes.toString('base64'), SIGNATURE: sign(null, bytes, privateKey).toString('base64'),
    RECEIPT_PUBLIC_KEY: publicKey.export({ type: 'spki', format: 'pem' }), GITHUB_REPOSITORY: good.repository,
    PR_NUMBER: '42', GITHUB_SHA: candidate.main, GITHUB_REF: 'refs/heads/main',
  };
}

test('accepts the tested merge or a head with an identical Git tree', () => {
  assert.deepEqual(verifyReceipt(dispatch(), candidate), good);
  const receipt = { ...good, tested: good.head };
  assert.deepEqual(verifyReceipt(dispatch(receipt), { ...candidate, sameTree: true }), receipt);
});

test('legacy receipts do not require a settings diff', () => {
  const withoutDiff = { ...candidate, get settingsScope() { throw new Error('unexpected diff read'); } };
  assert.deepEqual(verifyReceipt(dispatch(), withoutDiff), good);
});

test('rejects altered bytes and a valid receipt signed by another key', () => {
  assert.throws(() => verifyReceipt({ ...dispatch(), RECEIPT: dispatch({ ...good, build: 8 }).RECEIPT }, candidate));
  const other = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' });
  assert.throws(() => verifyReceipt({ ...dispatch(), RECEIPT_PUBLIC_KEY: other }, candidate));
});

test('rejects incorrect or incomplete signed evidence', () => {
  for (const update of [
    { repository: 'another/core' }, { pr: 43 }, { job: 'review' }, { head: candidate.base },
    { base: candidate.head }, { tested: candidate.head }, { build: 0 }, { schema: 2 },
    { checks: {} }, { checks: { ...good.checks, Test: 'SKIPPED' } }, { prerequisites: {} },
    { prerequisites: { ...good.prerequisites, 'model-egress-mysql': 'FAIL' } },
  ]) assert.throws(() => verifyReceipt(dispatch({ ...good, ...update }), candidate));
});

test('rejects moved PR head, merge base, dispatch ref, or verifier revision', () => {
  for (const update of [{ main: candidate.head }, { head: candidate.base }, { merge: candidate.base }]) {
    assert.throws(() => verifyReceipt(dispatch(), { ...candidate, ...update }));
  }
  for (const update of [{ GITHUB_SHA: candidate.head }, { GITHUB_REF: 'refs/heads/feature' }]) {
    assert.throws(() => verifyReceipt({ ...dispatch(), ...update }, candidate));
  }
});

const changes = (...entries) => [...entries.flat(), ''].join('\0');
const governance = ['M', 'features/settings/components/org-admin-governance.tsx'];
const members = ['M', 'features/settings/components/permissions-settings.tsx'];
const browser = ['M', 'tests/e2e/formal-trial-flow.spec.ts'];

test('scopes only allowlisted settings components and their test changes', () => {
  assert.deepEqual(settingsGateScope(changes(governance)), ['governance']);
  assert.deepEqual(settingsGateScope(changes(members, browser)), ['members']);
  assert.deepEqual(settingsGateScope(changes(governance, members, browser)), ['governance', 'members']);
  for (const diff of [
    changes(), changes(browser), changes(governance, browser),
    changes(['T', governance[1]]), changes(['D', members[1]]),
    changes(members, ['M', 'features/settings/actions.ts']),
    changes(members, ['M', 'prisma/schema.prisma']),
    changes(members, ['A', 'prisma/migrations/example/migration.sql']),
    changes(governance, ['M', 'package-lock.json']),
    changes(governance, ['M', '.github/workflows/ci.yml']),
  ]) assert.equal(settingsGateScope(diff), null);
});

test('accepts scoped receipts only for matching diffs and with all required settings tests', () => {
  const scopedCandidate = { ...candidate, settingsScope: ['members'] };
  const receipt = {
    ...good, schema: 2, scope: ['members'],
    prerequisites: {
      ...Object.fromEntries(prerequisites.map((name) => [name, 'N/A'])),
      'sidebar-navigation': 'PASS', 'settings-members': 'PASS', 'settings-member-browser': 'PASS',
    },
  };
  assert.deepEqual(verifyReceipt(dispatch(receipt), scopedCandidate), receipt);
  assert.throws(() => verifyReceipt(dispatch(receipt), candidate), /outside the settings scope/);
  assert.throws(() => verifyReceipt(dispatch({ ...receipt, scope: ['governance'] }), scopedCandidate), /differs/);
  for (const name of ['sidebar-navigation', 'settings-members', 'settings-member-browser']) {
    const { [name]: omitted, ...incomplete } = receipt.prerequisites;
    assert.equal(omitted, 'PASS');
    assert.throws(() => verifyReceipt(dispatch({ ...receipt, prerequisites: incomplete }), scopedCandidate));
  }
  const noTypeCheck = { ...receipt, checks: { ...receipt.checks, 'Type Check': 'N/A' } };
  assert.throws(() => verifyReceipt(dispatch(noTypeCheck), scopedCandidate), /Type Check/);
});

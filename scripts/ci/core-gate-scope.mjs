import { execFileSync } from 'node:child_process';

const settingsComponents = new Map([
  ['features/settings/components/org-admin-governance.tsx', 'governance'],
  ['features/settings/components/permissions-settings.tsx', 'members'],
  ['features/settings/settings-client.tsx', 'members'],
]);
const memberTests = new Set([
  'features/settings/permissions-dingtalk-dryrun-details.test.ts',
  'features/settings/permissions-member-goal-profile.test.tsx',
  'tests/e2e/formal-trial-flow.spec.ts',
]);

export function settingsGateScope(diff) {
  const fields = diff.split('\0');
  if (fields.pop() !== '' || fields.length % 2 !== 0) return null;
  const components = new Set();
  let hasMemberTest = false;
  for (let i = 0; i < fields.length; i += 2) {
    const [status, path] = fields.slice(i, i + 2);
    if (status === 'M' && settingsComponents.has(path)) {
      components.add(settingsComponents.get(path));
    } else if ((status === 'A' || status === 'M') && memberTests.has(path)) {
      hasMemberTest = true;
    } else {
      return null;
    }
  }
  if (components.size === 0 || (hasMemberTest && !components.has('members'))) return null;
  return [...components].sort();
}

export function readSettingsGateScope(directory, base, merge) {
  const diff = execFileSync('git', ['diff', '--no-renames', '--name-status', '-z', base, merge, '--'], {
    cwd: directory, encoding: 'utf8',
  });
  return settingsGateScope(diff);
}

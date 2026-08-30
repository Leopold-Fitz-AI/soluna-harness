import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { dshPluginStatus, installDsh, uninstallDsh, type DshInstallCommand } from '../src/dsh-install.js';

describe('DeepSeek Harness plugin installer', () => {
  it('installs, activates, reports, and removes a profile bundle', async () => {
    const dshHome = await mkdtemp(join(tmpdir(), 'soluna-dsh-home-'));
    const profileDir = join(dshHome, 'profiles', 'web');
    const runner: DshInstallCommand = vi.fn(async (_command, args) => {
      await mkdir(profileDir, { recursive: true });
      const removing = args.includes('remove');
      await writeFile(join(profileDir, 'package.json'), JSON.stringify({
        name: 'fixture',
        dependencies: removing ? {} : { '@soluna-harness/install': '0.1.0' },
        dsh: { profile: { bundles: removing ? [] : ['@soluna-harness/install'] } },
      }));
      return { stdout: '', stderr: '', code: 0 };
    });
    const options = { dshHome, profiles: ['web'], packageSpec: '/tmp/soluna-package', commandRunner: runner };
    const installed = await installDsh(options);
    expect(installed.changed).toBe(true);
    expect(installed.profiles[0]).toMatchObject({ profile: 'web', installed: true, bundleActive: true });
    expect(await dshPluginStatus('web', options)).toMatchObject({ installed: true, bundleActive: true, spec: '0.1.0' });
    const removed = await uninstallDsh(options);
    expect(removed.changed).toBe(true);
    expect(await dshPluginStatus('web', options)).toEqual({ installed: false, bundleActive: false });
    expect(runner).toHaveBeenCalledTimes(2);
  });

  it('preserves a pre-existing independently managed profile dependency', async () => {
    const dshHome = await mkdtemp(join(tmpdir(), 'soluna-dsh-home-'));
    const profileDir = join(dshHome, 'profiles', 'web');
    await mkdir(profileDir, { recursive: true });
    await writeFile(join(profileDir, 'package.json'), JSON.stringify({ dependencies: { '@soluna-harness/install': 'custom' }, dsh: { profile: { bundles: ['@soluna-harness/install'] } } }));
    const runner: DshInstallCommand = vi.fn();
    const installed = await installDsh({ dshHome, profiles: ['web'], commandRunner: runner });
    expect(installed.changed).toBe(false);
    expect(installed.warnings[0]).toContain('independently managed');
    const removed = await uninstallDsh({ dshHome, profiles: ['web'], commandRunner: runner });
    expect(removed.changed).toBe(false);
    expect(removed.profiles[0]).toMatchObject({ installed: true, bundleActive: true });
    expect(runner).not.toHaveBeenCalled();
  });

  it('rejects unsafe profile names and shell metacharacters before invoking DSH', async () => {
    const runner: DshInstallCommand = vi.fn();
    await expect(installDsh({ profiles: ['../escape'], commandRunner: runner })).rejects.toThrow(/Invalid DSH profile/);
    await expect(installDsh({ packageSpec: 'package & whoami', commandRunner: runner })).rejects.toThrow(/Invalid DSH package spec/);
    expect(runner).not.toHaveBeenCalled();
  });
});

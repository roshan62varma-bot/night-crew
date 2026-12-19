import { describe, it, expect } from 'vitest';
import { loadConfig, ConfigError } from '../src/config.js';
import path from 'node:path';

const REQUIRED_VARS = {
  SONAR_TOKEN: 'st',
  SONAR_ORG: 'org',
  SONAR_PROJECT_KEY: 'proj',
  TARGET_REPO: 'owner/repo',
  TARGET_DIR: '/x',
  GITHUB_MODELS_TOKEN: 'tok',
};

describe('config', () => {
  it('loads all default values with all required vars', () => {
    const env = { ...REQUIRED_VARS };
    const config = loadConfig(env, '/root');
    expect(config.sonar.token).toBe('st');
    expect(config.sonar.baseUrl).toBe('https://sonarcloud.io');
    expect(config.target.defaultBranch).toBe('master');
    expect(config.limits.fixesPerShift).toBe(25);
    expect(config.limits.shiftHours).toBe(7);
    expect(config.paths.root).toBe('/root');
    expect(config.paths.state).toBe(path.join('/root','state'));
    expect(config.paths.runs).toBe(path.join('/root','runs'));
  });

  it('throws error with all missing variables named', () => {
    try {
      loadConfig({}, '/r');
      throw new Error('should have thrown');
    } catch (e) {
      if (!(e instanceof ConfigError)) throw e;
      for (const key of Object.keys(REQUIRED_VARS)) {
        expect(e.message).toMatch(key);
      }
    }
  });

  it('throws ConfigError for two missing variables', () => {
    // Build environment object missing two required keys without using delete
    const env = { ...REQUIRED_VARS };
    const partialEnv = Object.fromEntries(
      Object.entries(env).filter(([k]) => k !== 'SONAR_ORG' && k !== 'TARGET_DIR')
    );
    try {
      loadConfig(partialEnv, '/r');
      throw new Error('should have thrown');
    } catch (e) {
      if (!(e instanceof ConfigError)) throw e;
      expect(e.message).toMatch('SONAR_ORG');
      expect(e.message).toMatch('TARGET_DIR');
    }
  });

  it('throws ConfigError if FIXES_PER_SHIFT is non-numeric', () => {
    const env = { ...REQUIRED_VARS, FIXES_PER_SHIFT: 'abc' };
    try {
      loadConfig(env, '/r');
      throw new Error('should have thrown');
    } catch (e) {
      if (!(e instanceof ConfigError)) throw e;
      expect(e.message).toMatch('FIXES_PER_SHIFT');
    }
  });

  it('accepts fractional SHIFT_HOURS', () => {
    const env = { ...REQUIRED_VARS, SHIFT_HOURS: '0.05' };
    const config = loadConfig(env, '/r');
    expect(config.limits.shiftHours).toBeCloseTo(0.05);
  });
});

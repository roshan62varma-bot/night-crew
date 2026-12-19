import { describe, it, expect } from 'vitest';
import { loadConfig, ConfigError } from '../src/config.js';
import path from 'node:path';

const REQUIRED_VARS = {
  SONAR_TOKEN: 'st',
  SONAR_ORG: 'org',
  SONAR_PROJECT_KEY: 'proj',
  TARGET_REPO: 'owner/repo',
  TARGET_DIR: '/x',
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

  it('does not require GITHUB_MODELS_TOKEN and applies model/tirion defaults', () => {
    const config = loadConfig({ ...REQUIRED_VARS }, '/r');
    expect(config.model).toEqual({
      id: 'qwen2.5-coder:7b',
      baseUrl: 'http://localhost:11434/v1',
      token: 'ollama',
    });
    expect(config.tirion).toEqual({
      bin: 'tirion',
      model: 'gpt-4.1',
      fallbackProfile: 'ollama',
      fallbackModel: 'qwen2.5-coder:7b',
    });
  });

  it('honours model and tirion overrides', () => {
    const config = loadConfig({
      ...REQUIRED_VARS,
      OMEGA_MODEL: 'm',
      OMEGA_MODEL_BASE_URL: 'http://h/v1',
      OMEGA_MODEL_API_KEY: 'k',
      TIRION_BIN: 'tb',
      TIRION_MODEL: 'tm',
      TIRION_FALLBACK_PROFILE: 'fp',
      TIRION_FALLBACK_MODEL: 'fm',
    }, '/r');
    expect(config.model).toEqual({ id: 'm', baseUrl: 'http://h/v1', token: 'k' });
    expect(config.tirion).toEqual({ bin: 'tb', model: 'tm', fallbackProfile: 'fp', fallbackModel: 'fm' });
  });

  it('defaults target.fixPaths to src/', () => {
    expect(loadConfig({ ...REQUIRED_VARS }, '/r').target.fixPaths).toEqual(['src/']);
  });

  it('parses TARGET_FIX_PATHS as a trimmed comma-separated list', () => {
    const config = loadConfig({ ...REQUIRED_VARS, TARGET_FIX_PATHS: ' src/ , lib/,, ' }, '/r');
    expect(config.target.fixPaths).toEqual(['src/', 'lib/']);
  });

  it('falls back to the default fixPaths when TARGET_FIX_PATHS is blank', () => {
    const config = loadConfig({ ...REQUIRED_VARS, TARGET_FIX_PATHS: ' , ' }, '/r');
    expect(config.target.fixPaths).toEqual(['src/']);
  });

  it('accepts fractional SHIFT_HOURS', () => {
    const env = { ...REQUIRED_VARS, SHIFT_HOURS: '0.05' };
    const config = loadConfig(env, '/r');
    expect(config.limits.shiftHours).toBeCloseTo(0.05);
  });
});

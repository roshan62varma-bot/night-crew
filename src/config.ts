import path from 'node:path';

export interface Config {
  sonar: { token: string; org: string; projectKey: string; baseUrl: string };
  target: { repo: string; dir: string; defaultBranch: string; setupCommand: string; testCommand: string; fixPaths: string[] };
  limits: {
    shiftHours: number;
    fixesPerShift: number;
    tirionTimeoutSec: number;
    cooldownSec: number;
    maxFiles: number;
    maxChangedLines: number;
    llmCallsPerShift: number;
    gateTimeoutMin: number;
  };
  model: { id: string; baseUrl: string; token: string };
  tirion: {
    bin: string;
    model: string;
    fallbackProfile: string;
    fallbackModel: string;
  };
  paths: { root: string; state: string; runs: string; reports: string; work: string };
}

export class ConfigError extends Error {}

const REQUIRED_VARS = [
  'SONAR_TOKEN',
  'SONAR_ORG',
  'SONAR_PROJECT_KEY',
  'TARGET_REPO',
  'TARGET_DIR'
] as const;

const DEFAULT_STRINGS: Record<string, string> = {
  SONAR_BASE_URL: 'https://sonarcloud.io',
  TARGET_DEFAULT_BRANCH: 'master',
  TARGET_SETUP_COMMAND: '',
  TARGET_TEST_COMMAND: 'npm test',
  TARGET_FIX_PATHS: 'src/',

  OMEGA_MODEL: 'qwen2.5-coder:7b',
  OMEGA_MODEL_BASE_URL: 'http://localhost:11434/v1',
  OMEGA_MODEL_API_KEY: 'ollama',

  TIRION_BIN: 'tirion',
  TIRION_MODEL: 'gpt-4.1',
  TIRION_FALLBACK_PROFILE: 'ollama',
  TIRION_FALLBACK_MODEL: 'qwen2.5-coder:7b'
};

const DEFAULT_NUMBERS: Record<string, number> = {
  SHIFT_HOURS: 7,
  FIXES_PER_SHIFT: 25,
  TIRION_TIMEOUT_SEC: 900,
  COOLDOWN_SEC: 240,
  MAX_FILES: 2,
  MAX_CHANGED_LINES: 60,
  LLM_CALLS_PER_SHIFT: 60,
  GATE_TIMEOUT_MIN: 20,
};

const NUMERIC_ENV_VARS = [
  'SHIFT_HOURS', 'FIXES_PER_SHIFT', 'TIRION_TIMEOUT_SEC', 'COOLDOWN_SEC',
  'MAX_FILES', 'MAX_CHANGED_LINES', 'LLM_CALLS_PER_SHIFT', 'GATE_TIMEOUT_MIN'] as const;

function parseList(value: string): string[] {
  return value
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function getFixPaths(env: NodeJS.ProcessEnv): string[] {
  const list = parseList(getEnvVar(env, 'TARGET_FIX_PATHS'));
  return list.length > 0 ? list : parseList(DEFAULT_STRINGS.TARGET_FIX_PATHS ?? 'src/');
}

function getEnvVar(env: NodeJS.ProcessEnv, key: string): string {
  return (env[key] !== undefined) ? env[key]! : DEFAULT_STRINGS[key] ?? '';
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, root: string = process.cwd()): Config {
  const missingVars = REQUIRED_VARS.filter(v => !env[v]);
  if (missingVars.length > 0) {
    throw new ConfigError(`Missing env vars: ${missingVars.join(', ')}`);
  }
  const numericVars: Partial<Record<string, number>> = {};
  for (const k of NUMERIC_ENV_VARS) {
    if (env[k] !== undefined) {
      const val = Number(env[k]);
      if (!Number.isFinite(val) || val <= 0) {
        throw new ConfigError(`Invalid value for ${k}`);
      }
      numericVars[k] = val;
    } else {
      numericVars[k] = DEFAULT_NUMBERS[k];
    }
  }
  return {
    sonar: {
      token: env.SONAR_TOKEN!,
      org: env.SONAR_ORG!,
      projectKey: env.SONAR_PROJECT_KEY!,
      baseUrl: getEnvVar(env, 'SONAR_BASE_URL')
    },
    target: {
      repo: env.TARGET_REPO!,
      dir: env.TARGET_DIR!,
      defaultBranch: getEnvVar(env, 'TARGET_DEFAULT_BRANCH'),
      setupCommand: getEnvVar(env, 'TARGET_SETUP_COMMAND'),
      testCommand: getEnvVar(env, 'TARGET_TEST_COMMAND'),
      fixPaths: getFixPaths(env),
    },
    limits: {
      shiftHours: numericVars.SHIFT_HOURS!,
      fixesPerShift: numericVars.FIXES_PER_SHIFT!,
      tirionTimeoutSec: numericVars.TIRION_TIMEOUT_SEC!,
      cooldownSec: numericVars.COOLDOWN_SEC!,
      maxFiles: numericVars.MAX_FILES!,
      maxChangedLines: numericVars.MAX_CHANGED_LINES!,
      llmCallsPerShift: numericVars.LLM_CALLS_PER_SHIFT!,
      gateTimeoutMin: numericVars.GATE_TIMEOUT_MIN!,
    },
    model: {
      id: getEnvVar(env, 'OMEGA_MODEL'),
      baseUrl: getEnvVar(env, 'OMEGA_MODEL_BASE_URL'),
      token: getEnvVar(env, 'OMEGA_MODEL_API_KEY'),
    },
    tirion: {
      bin: getEnvVar(env, 'TIRION_BIN'),
      model: getEnvVar(env, 'TIRION_MODEL'),
      fallbackProfile: getEnvVar(env, 'TIRION_FALLBACK_PROFILE'),
      fallbackModel: getEnvVar(env, 'TIRION_FALLBACK_MODEL'),
    },
    paths: {
      root,
      state: path.join(root, 'state'),
      runs: path.join(root, 'runs'),
      reports: path.join(root, 'reports'),
      work: path.join(root, '.work'),
    },
  };
}

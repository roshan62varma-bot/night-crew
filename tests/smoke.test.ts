import { describe, it, expect } from 'vitest';
import * as config from '../src/config.js';

describe('smoke', () => {
  it('imports config.ts without error', () => {
    expect(config).toBeDefined();
  });
});

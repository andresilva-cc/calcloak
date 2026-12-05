// Tests the lang-bootstrap external script.
// Verifies locale-bootstrap.js exists with correct logic AND index.html references it before the module bundle.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const webRoot = join(import.meta.dirname, '../..');
const html = readFileSync(join(webRoot, 'index.html'), 'utf-8');
const bootstrapJs = readFileSync(join(webRoot, 'public/locale-bootstrap.js'), 'utf-8');

describe('index.html lang bootstrap — external script reference', () => {
  it('index.html references /locale-bootstrap.js (no inline script)', () => {
    expect(html).toContain('src="/locale-bootstrap.js"');
    // Must not fall back to an inline localStorage script
    expect(html).not.toContain('localStorage.getItem');
  });

  it('/locale-bootstrap.js reference appears before the module bundle', () => {
    const bootstrapIdx = html.indexOf('src="/locale-bootstrap.js"');
    const moduleIdx = html.indexOf('type="module"');
    expect(bootstrapIdx).toBeGreaterThan(-1);
    expect(moduleIdx).toBeGreaterThan(-1);
    expect(bootstrapIdx).toBeLessThan(moduleIdx);
  });
});

describe('locale-bootstrap.js — logic', () => {
  it('reads the correct localStorage key: calcloak_locale', () => {
    expect(bootstrapJs).toContain('localStorage.getItem(\'calcloak_locale\')');
  });

  it('sets document.documentElement.lang', () => {
    expect(bootstrapJs).toContain('document.documentElement.lang');
  });

  it('only allows known valid locales via equality guards (pt-BR and en-US)', () => {
    // Must use === equality, not a loose contains check
    expect(bootstrapJs).toMatch(/=== 'pt-BR'/);
    expect(bootstrapJs).toMatch(/=== 'en-US'/);
  });

  it('wraps localStorage access in try/catch to handle private-browsing restrictions', () => {
    expect(bootstrapJs).toContain('try {');
    expect(bootstrapJs).toContain('} catch');
  });
});

#!/usr/bin/env node
// Pre-commit gitleaks scan.
//
// Runs `gitleaks protect --staged` to scan only the files staged for this
// commit. Fails the commit (exit 1) when gitleaks reports a finding.
//
// If gitleaks is not installed locally, prints a warning and exits 0 so the
// commit is not blocked. Install gitleaks to make this a hard gate:
//   macOS:  brew install gitleaks
//   Linux:  https://github.com/gitleaks/gitleaks/releases
//   Windows: choco install gitleaks  OR  scoop install gitleaks
//
// CI always runs gitleaks regardless — the pre-commit hook is a fast-feedback
// convenience, not the sole gate.

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

// Resolve the config path relative to this script so the hook works regardless
// of the working directory from which `git commit` is invoked.
const configPath = join(import.meta.dirname, '..', '.gitleaks.toml');

// Locate the gitleaks binary. On Windows `where` finds executables; on
// POSIX systems we check common install locations via existsSync/PATH resolution.
// We rely on execFileSync's ENOENT to signal "not installed" rather than shelling
// out to `which` — that avoids a separate child process and works on all platforms.
let gitleaksInstalled = true;
try {
  execFileSync('gitleaks', ['version'], { stdio: 'pipe' });
} catch (err) {
  if (/** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT') {
    gitleaksInstalled = false;
  } else {
    // `gitleaks version` failed for a reason other than ENOENT — binary exists.
    gitleaksInstalled = true;
  }
}

if (!gitleaksInstalled) {
  console.warn(
    '[pre-commit] WARNING: gitleaks not found — skipping local secret scan.\n' +
    '            Install it to catch secrets before push: https://github.com/gitleaks/gitleaks#installing\n' +
    '            CI will still block on detected secrets.',
  );
  process.exit(0);
}

try {
  execFileSync('gitleaks', ['protect', '--staged', '--config', configPath, '--verbose'], {
    stdio: 'inherit',
  });
} catch {
  // gitleaks exited non-zero because it found a secret; output already printed above.
  console.error('[pre-commit] gitleaks found a secret in the staged files. Commit blocked.');
  process.exit(1);
}

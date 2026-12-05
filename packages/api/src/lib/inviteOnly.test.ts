import { describe, expect, it } from 'vitest';

import { isInviteOnlyRegistration } from './inviteOnly.js';

describe('isInviteOnlyRegistration', () => {
  it.each([
    [{}, true],
    [{ INVITE_ONLY_REGISTRATION: '' }, true],
    [{ INVITE_ONLY_REGISTRATION: 'true' }, true],
    [{ INVITE_ONLY_REGISTRATION: 'yes' }, true],
    [{ INVITE_ONLY_REGISTRATION: 'false' }, false],
    [{ INVITE_ONLY_REGISTRATION: ' FALSE ' }, false],
  ])('%j → %s', (env, expected) => {
    expect(isInviteOnlyRegistration(env as NodeJS.ProcessEnv)).toBe(expected);
  });
});

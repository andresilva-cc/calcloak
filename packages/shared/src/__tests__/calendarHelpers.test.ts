import { describe, expect, it } from 'vitest';

import {
  assertTrustedGraphUrl,
  deriveCalendarKindGoogle,
  deriveCalendarKindMicrosoft,
  deriveIsWritableGoogle,
  deriveIsWritableMicrosoft,
  isPollOnlySource,
  isTrustedGraphUrl,
  shouldSubscribeWebhook,
} from '../calendarHelpers.js';

describe('deriveIsWritableGoogle', () => {
  it('returns true for owner', () => {
    expect(deriveIsWritableGoogle('owner')).toBe(true);
  });

  it('returns true for writer', () => {
    expect(deriveIsWritableGoogle('writer')).toBe(true);
  });

  it('returns false for reader', () => {
    expect(deriveIsWritableGoogle('reader')).toBe(false);
  });

  it('returns false for freeBusyReader', () => {
    expect(deriveIsWritableGoogle('freeBusyReader')).toBe(false);
  });

  it('returns false for null', () => {
    expect(deriveIsWritableGoogle(null)).toBe(false);
  });

  it('returns false for undefined', () => {
    expect(deriveIsWritableGoogle(undefined)).toBe(false);
  });
});

describe('deriveIsWritableMicrosoft', () => {
  it('returns true when canEdit is true', () => {
    expect(deriveIsWritableMicrosoft(true)).toBe(true);
  });

  it('returns false when canEdit is false', () => {
    expect(deriveIsWritableMicrosoft(false)).toBe(false);
  });

  it('returns false when canEdit is null', () => {
    expect(deriveIsWritableMicrosoft(null)).toBe(false);
  });

  it('returns false when canEdit is undefined', () => {
    expect(deriveIsWritableMicrosoft(undefined)).toBe(false);
  });
});

describe('deriveCalendarKindGoogle', () => {
  const email = 'user@gmail.com';

  it('detects holiday calendar', () => {
    expect(deriveCalendarKindGoogle('en.usa#holiday@group.v.calendar.google.com', email)).toBe('holiday');
  });

  it('detects birthday/contacts calendar', () => {
    expect(deriveCalendarKindGoogle('user#contacts@group.v.calendar.google.com', email)).toBe('birthday');
  });

  it('detects group/shared calendar', () => {
    expect(deriveCalendarKindGoogle('abc123@group.calendar.google.com', email)).toBe('group');
  });

  it('detects import/subscribed calendar via import.calendar.google.com', () => {
    expect(deriveCalendarKindGoogle('abc@import.calendar.google.com', email)).toBe('subscribed');
  });

  it('detects primary calendar (matches account email)', () => {
    expect(deriveCalendarKindGoogle('user@gmail.com', 'user@gmail.com')).toBe('primary');
  });

  it('returns secondary for a non-primary Gmail-like id', () => {
    expect(deriveCalendarKindGoogle('other@gmail.com', 'user@gmail.com')).toBe('secondary');
  });

  it('returns secondary for a googlemail.com address', () => {
    expect(deriveCalendarKindGoogle('other@googlemail.com', 'user@gmail.com')).toBe('secondary');
  });

  it('detects subscribed calendar from external non-Google domain', () => {
    expect(deriveCalendarKindGoogle('sports@example.com', email)).toBe('subscribed');
  });

  it('returns secondary for other calendar.google.com domains', () => {
    // e.g. user-created secondary calendars with a google.com suffix
    expect(deriveCalendarKindGoogle('abc@m.calendar.google.com', email)).toBe('secondary');
  });
});

describe('deriveCalendarKindMicrosoft', () => {
  it('returns primary when isDefaultCalendar is true', () => {
    expect(deriveCalendarKindMicrosoft('Calendar', true, true)).toBe('primary');
  });

  it('returns primary for default name "Calendar" when canEdit=true', () => {
    expect(deriveCalendarKindMicrosoft('Calendar', true)).toBe('primary');
  });

  it('returns primary for default name case-insensitively', () => {
    expect(deriveCalendarKindMicrosoft('  calendar  ', true)).toBe('primary');
  });

  it('returns shared when canEdit is false', () => {
    expect(deriveCalendarKindMicrosoft('Team Calendar', false)).toBe('shared');
  });

  it('returns secondary for a named calendar with canEdit=true', () => {
    expect(deriveCalendarKindMicrosoft('Work', true)).toBe('secondary');
  });

  it('returns secondary when canEdit is null', () => {
    expect(deriveCalendarKindMicrosoft('Work', null)).toBe('secondary');
  });
});

describe('shouldSubscribeWebhook', () => {
  it('returns true for writable primary calendar', () => {
    expect(shouldSubscribeWebhook({ isWritable: true, calendarKind: 'primary' })).toBe(true);
  });

  it('returns true for writable secondary calendar', () => {
    expect(shouldSubscribeWebhook({ isWritable: true, calendarKind: 'secondary' })).toBe(true);
  });

  it('returns true when isWritable is null (unknown, assume may be subscribable)', () => {
    expect(shouldSubscribeWebhook({ isWritable: null, calendarKind: null })).toBe(true);
  });

  it('returns false when isWritable is false', () => {
    expect(shouldSubscribeWebhook({ isWritable: false, calendarKind: 'secondary' })).toBe(false);
  });

  it('returns false for subscribed calendar kind', () => {
    expect(shouldSubscribeWebhook({ isWritable: true, calendarKind: 'subscribed' })).toBe(false);
  });

  it('returns false for holiday calendar kind', () => {
    expect(shouldSubscribeWebhook({ isWritable: true, calendarKind: 'holiday' })).toBe(false);
  });

  it('returns false for birthday calendar kind', () => {
    expect(shouldSubscribeWebhook({ isWritable: true, calendarKind: 'birthday' })).toBe(false);
  });

  it('returns false for group calendar kind', () => {
    expect(shouldSubscribeWebhook({ isWritable: true, calendarKind: 'group' })).toBe(false);
  });

  it('returns true for shared calendar kind (writable shared)', () => {
    // Shared calendars with canEdit=true should get webhooks
    expect(shouldSubscribeWebhook({ isWritable: true, calendarKind: 'shared' })).toBe(true);
  });

  it('returns false when isWritable is null and calendarKind is subscribed (legacy row with kind backfilled but isWritable still null)', () => {
    expect(shouldSubscribeWebhook({ isWritable: null, calendarKind: 'subscribed' })).toBe(false);
  });
});

describe('isPollOnlySource', () => {
  it('returns true for read-only calendar (isWritable=false)', () => {
    expect(isPollOnlySource({ isWritable: false, calendarKind: 'primary' })).toBe(true);
  });

  it('returns true for subscribed kind', () => {
    expect(isPollOnlySource({ isWritable: true, calendarKind: 'subscribed' })).toBe(true);
  });

  it('returns true for holiday kind', () => {
    expect(isPollOnlySource({ isWritable: true, calendarKind: 'holiday' })).toBe(true);
  });

  it('returns true for birthday kind', () => {
    expect(isPollOnlySource({ isWritable: true, calendarKind: 'birthday' })).toBe(true);
  });

  it('returns true for group kind', () => {
    expect(isPollOnlySource({ isWritable: true, calendarKind: 'group' })).toBe(true);
  });

  it('returns false for writable primary calendar', () => {
    expect(isPollOnlySource({ isWritable: true, calendarKind: 'primary' })).toBe(false);
  });

  it('returns false for writable secondary calendar', () => {
    expect(isPollOnlySource({ isWritable: true, calendarKind: 'secondary' })).toBe(false);
  });

  it('returns false for writable shared calendar', () => {
    expect(isPollOnlySource({ isWritable: true, calendarKind: 'shared' })).toBe(false);
  });

  it('returns false for null isWritable and null calendarKind (unknown legacy row)', () => {
    expect(isPollOnlySource({ isWritable: null, calendarKind: null })).toBe(false);
  });

  it('returns true when isWritable is false regardless of kind', () => {
    expect(isPollOnlySource({ isWritable: false, calendarKind: null })).toBe(true);
  });
});

describe('isTrustedGraphUrl', () => {
  it('returns true for a valid https graph.microsoft.com URL', () => {
    expect(isTrustedGraphUrl('https://graph.microsoft.com/v1.0/me/calendars?$skiptoken=abc')).toBe(true);
  });

  it('returns false for http (non-https)', () => {
    expect(isTrustedGraphUrl('http://graph.microsoft.com/v1.0/me/calendars')).toBe(false);
  });

  it('returns false for a different host', () => {
    expect(isTrustedGraphUrl('https://evil.com/steal?token=x')).toBe(false);
  });

  it('returns false for a subdomain-prefix attack (graph.microsoft.com.evil.com)', () => {
    expect(isTrustedGraphUrl('https://graph.microsoft.com.evil.com/v1.0/me/calendars')).toBe(false);
  });

  it('returns false for a userinfo-injection attack (https://graph.microsoft.com@evil.com/x)', () => {
    expect(isTrustedGraphUrl('https://graph.microsoft.com@evil.com/x')).toBe(false);
  });

  it('returns false for garbage input', () => {
    expect(isTrustedGraphUrl('not-a-url')).toBe(false);
  });

  it('returns false for empty string', () => {
    expect(isTrustedGraphUrl('')).toBe(false);
  });
});

describe('assertTrustedGraphUrl', () => {
  it('does not throw for a valid graph.microsoft.com https URL', () => {
    expect(() => assertTrustedGraphUrl('https://graph.microsoft.com/v1.0/me/events?$skiptoken=tok')).not.toThrow();
  });

  it('throws for http URL', () => {
    expect(() => assertTrustedGraphUrl('http://graph.microsoft.com/v1.0/me/events')).toThrow('Untrusted @odata.nextLink URL rejected');
  });

  it('throws for a different host', () => {
    expect(() => assertTrustedGraphUrl('https://evil.com/capture')).toThrow('Untrusted @odata.nextLink URL rejected');
  });

  it('throws for a subdomain-prefix attack', () => {
    expect(() => assertTrustedGraphUrl('https://graph.microsoft.com.evil.com/v1.0/me')).toThrow('Untrusted @odata.nextLink URL rejected');
  });

  it('throws for a userinfo-injection attack (https://graph.microsoft.com@evil.com/x)', () => {
    expect(() => assertTrustedGraphUrl('https://graph.microsoft.com@evil.com/x')).toThrow('Untrusted @odata.nextLink URL rejected');
  });

  it('throws for garbage input', () => {
    expect(() => assertTrustedGraphUrl('not-a-url')).toThrow('Untrusted @odata.nextLink URL rejected');
  });
});

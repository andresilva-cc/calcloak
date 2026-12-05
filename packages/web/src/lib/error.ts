import type { ParseKeys } from 'i18next';

export function getUserFriendlyError(err: unknown, fallback: string): string {
  if (!(err instanceof Error)) return fallback;
  const msg = err.message;
  if (msg.length > 200 || msg.includes('at ') || msg.includes('Error:')) {
    return fallback;
  }
  return msg;
}

type MappingErrorCode =
  | 'DESTINATION_CALENDAR_READ_ONLY'
  | 'BIDIRECTIONAL_REQUIRES_WRITABLE_CALENDARS'
  | 'SOURCE_CALENDAR_NO_EVENT_ACCESS'
  | 'CONFLICT'
  | 'REVERSE_MAPPING_EXISTS';

const MAPPING_ERROR_KEY_MAP: Record<MappingErrorCode, ParseKeys> = {
  DESTINATION_CALENDAR_READ_ONLY: 'errors.DESTINATION_CALENDAR_READ_ONLY',
  BIDIRECTIONAL_REQUIRES_WRITABLE_CALENDARS: 'errors.BIDIRECTIONAL_REQUIRES_WRITABLE_CALENDARS',
  SOURCE_CALENDAR_NO_EVENT_ACCESS: 'errors.SOURCE_CALENDAR_NO_EVENT_ACCESS',
  CONFLICT: 'errors.CONFLICT',
  REVERSE_MAPPING_EXISTS: 'errors.REVERSE_MAPPING_EXISTS',
};

/**
 * Returns the i18n key for a known mapping-create error code, or null for unknown errors.
 * Call site should pass result to t() when non-null, else fall back to getUserFriendlyError.
 */
export function getMappingCreateErrorKey(err: unknown): ParseKeys | null {
  if (err instanceof Error) {
    const code = (err as { code?: string }).code;
    if (typeof code === 'string' && Object.prototype.hasOwnProperty.call(MAPPING_ERROR_KEY_MAP, code)) {
      return MAPPING_ERROR_KEY_MAP[code as MappingErrorCode];
    }
  }
  return null;
}

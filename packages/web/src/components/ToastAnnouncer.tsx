import type React from 'react';
import { useEffect, useRef, useState } from 'react';
// useSonner is a documented public export of sonner (see sonner/dist/index.d.ts)
import { useSonner } from 'sonner';

/**
 * Mirrors error toasts into an assertive live region (WCAG 4.1.3).
 *
 * Sonner's <Toaster> renders a <section aria-live="polite"> that announces ALL
 * toast types. This component adds a second, assertive announcement for errors
 * only — meaning error toasts are announced twice (politely by Sonner, then
 * assertively here). This is an accepted trade-off: sonner v2.0.7 exposes no
 * per-toast or per-region API to suppress its own aria-live container, so
 * suppression is impossible without forking the library. An important error
 * announced twice is better than announced only politely (or missed).
 * Non-error toasts are unaffected: they continue to be announced once, politely
 * by Sonner's own region.
 */
export function ToastAnnouncer(): React.ReactElement {
  const { toasts } = useSonner();
  const [assertiveMessage, setAssertiveMessage] = useState('');
  const announcedIds = useRef(new Set<string | number>());

  useEffect(() => {
    const activeIds = new Set(toasts.map(t => t.id));
    // Prune ids that are no longer in the active toast list so re-shown toasts re-announce
    announcedIds.current = new Set([...announcedIds.current].filter(id => activeIds.has(id)));

    const errorToast = toasts.find(
      t => t.type === 'error' && !announcedIds.current.has(t.id),
    );
    if (errorToast) {
      announcedIds.current.add(errorToast.id);
      const title = typeof errorToast.title === 'string' ? errorToast.title : '';
      setAssertiveMessage(title);
      // Clear after announcement so the same text re-triggers on repeat errors
      const timer = setTimeout(() => {
        setAssertiveMessage('');
      }, 500);
      return () => {
        clearTimeout(timer);
      };
    }
    return undefined;
  }, [toasts]);

  return (
    <div
      role="alert"
      aria-live="assertive"
      aria-atomic="true"
      className="sr-only"
    >
      {assertiveMessage}
    </div>
  );
}

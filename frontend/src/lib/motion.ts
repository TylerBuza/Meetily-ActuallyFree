/** JS scroll options override CSS scroll-behavior, so consult the current
 * preference at the time of the action (the OS setting can change mid-call). */
export function scrollBehavior(): ScrollBehavior {
  return typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    ? 'instant'
    : 'smooth';
}

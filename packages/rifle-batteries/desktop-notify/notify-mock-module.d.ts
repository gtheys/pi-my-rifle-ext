// AIDEV-NOTE: PMR-Y62F — type surface for the cache-busted notify.ts import in
// notify.test.ts (see the AIDEV-NOTE there for why the query string exists).
// notify.ts is stateless, so the busted instance is behaviorally identical;
// this declaration only gives TypeScript the same named exports.
declare module '*batteries-exec-mock' {
  export type { DesktopNotifyConfig, NtfyConfig } from './notify.ts'
  export { dispatchNotification, loadConfig } from './notify.ts'
}

// AIDEV-NOTE: PMR-Y62F — shared UI mutex, extracted from pi-sudo and
// pi-ask-user-question (previously two identical module-local copies). The
// globalThis key __piSharedUiLock is a CROSS-INSTALL contract: standalone
// npm installs of @gtheys/pi-sudo / @gtheys/pi-ask-user-question and any
// other popup-style tool coordinate on this exact key — NEVER rename it.
// ctx.ui.custom()/editor handle one active call, so ALL pop-up-style tools
// must serialize against each other, not just against themselves.

export interface SharedUiLock {
  withLock<T>(fn: () => T | Promise<T>): Promise<T>
}

const SHARED_UI_LOCK_KEY = '__piSharedUiLock'

type GlobalWithUiLock = typeof globalThis & { __piSharedUiLock?: SharedUiLock }

export function getSharedUiLock(): SharedUiLock {
  const g = globalThis as GlobalWithUiLock
  if (!g[SHARED_UI_LOCK_KEY]) {
    let chain: Promise<void> = Promise.resolve()
    g[SHARED_UI_LOCK_KEY] = {
      withLock<T>(fn: () => T | Promise<T>): Promise<T> {
        const prev = chain
        let release: () => void = () => {}
        chain = new Promise<void>((resolve) => {
          release = resolve
        })
        return prev.then(fn).finally(() => release())
      },
    }
  }
  return g[SHARED_UI_LOCK_KEY]
}

export function withUILock<T>(fn: () => Promise<T>): Promise<T> {
  return getSharedUiLock().withLock(fn)
}

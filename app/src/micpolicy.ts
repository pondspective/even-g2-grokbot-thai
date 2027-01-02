// When the always-open mic (wake word on) opens and closes. Rule: open while the app's page is
// showing on the glasses, closed when it isn't.
// The system menu (tap then long press) sends FOREGROUND_ENTER → item click (if any) → FOREGROUND_EXIT
// while the app stays on screen, so an EXIT soon after an ENTER or a menu click is the menu closing,
// not the app leaving. Default rule pending the hardware event log (plan Task 1); adjust here if it
// shows otherwise.
const FOREGROUND_ENTER = 4
const FOREGROUND_EXIT = 5
const ABNORMAL_EXIT = 6
const SYSTEM_EXIT = 7

export const MENU_GRACE_MS = 5000

export class MicPolicy {
  private readonly menuGraceMs: number
  private lastMenuAt = -Infinity

  constructor(menuGraceMs = MENU_GRACE_MS) {
    this.menuGraceMs = menuGraceMs
  }

  /** `type` is an OsEventTypeList value. */
  event(type: number, now: number): 'open' | 'close' | undefined {
    switch (type) {
      case FOREGROUND_ENTER:
        this.lastMenuAt = now
        return 'open'
      case FOREGROUND_EXIT:
        return now - this.lastMenuAt < this.menuGraceMs ? undefined : 'close'
      case ABNORMAL_EXIT:
      case SYSTEM_EXIT:
        return 'close'
      default:
        return undefined
    }
  }

  menuClicked(now: number): void {
    this.lastMenuAt = now
  }
}

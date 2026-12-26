import { getUserSettingsDb } from '../database/userSettingsDb'
import { publishRuntimeEvent } from './runtime-events/runtimeEventBus'

/**
 * The stop-everything switch for automations: while it is on, neither chat routines nor workflow schedules start
 * anything. Due work waits; when it is switched off again each one runs once and goes on from there.
 */
export const AutomationSwitch = {
  isPaused() {
    const row = getUserSettingsDb().prepare("SELECT value FROM automation_state WHERE key = 'paused'").get() as { value: string } | undefined
    return row?.value === '1'
  },
  /** Stores the switch; only an actual change is announced, after it is saved. */
  setPaused(paused: boolean) {
    if (AutomationSwitch.isPaused() === paused) return paused
    getUserSettingsDb().prepare("INSERT INTO automation_state (key, value) VALUES ('paused', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')").run(paused ? '1' : '0')
    publishRuntimeEvent({ name: 'automation.switch.changed', topic: 'graph-schedule', visibility: 'all', payload: { paused } })
    return paused
  },
}

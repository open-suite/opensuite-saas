import { stored } from './store.js'
export {
  DEFAULT_THREAD_ACTIONS,
  DEFAULT_THREAD_CUTOFF,
  DEFAULT_NAV_PINS,
  MAX_NAV_PINS,
  normalizeThreadActions,
  splitThreadActions,
  resolveNavPins,
} from './prefs-core.js'

export const navPins = stored('os:nav-pins')

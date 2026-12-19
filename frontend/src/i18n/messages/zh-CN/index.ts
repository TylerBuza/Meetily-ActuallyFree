import type { Messages } from '../en'
import access from './access.ts'
import app from './app.ts'
import autoExport from './autoExport.ts'
import common from './common.ts'
import dates from './dates.ts'
import exportDoc from './exportDoc.ts'
import feedback from './feedback.ts'
import home from './home.ts'
import importing from './importing.ts'
import labs from './labs.ts'
import meeting from './meeting.ts'
import modelCatalog from './modelCatalog.ts'
import modelManagers from './modelManagers.ts'
import models from './models.ts'
import onboarding from './onboarding.ts'
import people from './people.ts'
import recording from './recording.ts'
import settings from './settings.ts'
import shell from './shell.ts'
import summaries from './summaries.ts'
import ui from './ui.ts'

/**
 * Simplified Chinese messages. Typed with the English shape so a missing key is
 * a compile error; `tests/i18n/messages.test.ts` also checks key parity and
 * placeholder agreement at runtime.
 */
export const zhCN: Messages = {
  access,
  app,
  autoExport,
  common,
  dates,
  exportDoc,
  feedback,
  home,
  importing,
  labs,
  meeting,
  modelCatalog,
  modelManagers,
  models,
  onboarding,
  people,
  recording,
  settings,
  shell,
  summaries,
  ui,
}

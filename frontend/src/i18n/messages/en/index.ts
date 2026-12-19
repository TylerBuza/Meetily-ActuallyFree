import type { MessagePath, Translatable } from '../../types'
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
 * English is the reference locale: every message lives here first, and its
 * shape defines the keys other locales must provide.
 */
export const en = {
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
} as const

export type Messages = Translatable<typeof en>

export type MessageKey = MessagePath<typeof en>

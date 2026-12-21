/**
 * Guards the message catalogues: every English message needs a Simplified
 * Chinese translation with the same placeholders, so a UI string cannot quietly
 * fall back to English in a packaged build.
 */
import { expect, test } from 'bun:test'
import { LOCALES, DEFAULT_LOCALE, detectLocale } from '../../src/i18n/locales'
import type { MessageKey } from '../../src/i18n/messages/en'
import { MESSAGES, interpolate, translate } from '../../src/i18n/translate'

const enKeys = Object.keys(MESSAGES.en).sort()
const zhKeys = Object.keys(MESSAGES['zh-CN']).sort()

const placeholders = (text: string): string[] =>
  [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort()

test('the locale registry offers English, Simplified Chinese and Japanese with English as the fallback', () => {
  expect(LOCALES.map((locale) => locale.id)).toEqual(['en', 'zh-CN', 'ja'])
  expect(DEFAULT_LOCALE).toBe('en')
})

test('device matching follows preference order and respects Chinese script before region', () => {
  expect(detectLocale(['fr-FR', 'not_a_tag', 'JA-jp', 'en-GB'])).toBe('ja')
  expect(detectLocale(['es-419', 'en-GB', 'ja-JP'])).toBe('en')
  for (const tag of ['zh', 'zh-CN', 'zh-SG', 'zh-Hans', 'zh-Hans-TW', 'zh-Hans-HK', 'zh-CN-u-nu-hanidec']) {
    expect(detectLocale([tag])).toBe('zh-CN')
  }
  for (const tag of ['zh-TW', 'zh-HK', 'zh-MO', 'zh-Hant', 'zh-Hant-CN', 'yue-HK', 'fr-FR']) {
    expect(detectLocale([tag])).toBeNull()
    expect(detectLocale([tag, 'ja'])).toBe('ja')
  }
  expect(detectLocale([])).toBeNull()
})

test('Japanese covers the entire setup namespace and falls back to English elsewhere', () => {
  expect(Object.keys(MESSAGES.ja).filter(key => key.startsWith('onboarding.')).sort())
    .toEqual(enKeys.filter(key => key.startsWith('onboarding.')))
  for (const [key, text] of Object.entries(MESSAGES.ja)) {
    expect(text.trim()).not.toBe('')
    if (key.startsWith('onboarding.')) expect(text).toMatch(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u)
    expect(placeholders(text)).toEqual(placeholders(MESSAGES.en[key]))
  }
  expect(translate('ja', 'recording.noticeNoConsent')).toContain('同意')
  expect(translate('ja', 'settings.uiLanguageTitle')).toBe('表示言語')
  expect(translate('ja', 'autoExport.title')).toBe(MESSAGES.en['autoExport.title'])
})
test('both locales are populated', () => {
  expect(enKeys.length).toBeGreaterThan(100)
  expect(zhKeys.length).toBe(enKeys.length)
})

test('every English message has a Chinese translation and no extra Chinese keys exist', () => {
  const missing = enKeys.filter((key) => !zhKeys.includes(key))
  const extra = zhKeys.filter((key) => !enKeys.includes(key))
  expect({ missing, extra }).toEqual({ missing: [], extra: [] })
})

test('no message is empty', () => {
  const empty = [
    ...enKeys.filter((key) => MESSAGES.en[key].trim() === '').map((key) => `en:${key}`),
    ...zhKeys.filter((key) => MESSAGES['zh-CN'][key].trim() === '').map((key) => `zh-CN:${key}`),
  ]
  expect(empty).toEqual([])
})

test('each translation uses exactly the placeholders of its English message', () => {
  const mismatched = enKeys
    .map((key) => {
      const en = placeholders(MESSAGES.en[key])
      const zh = placeholders(MESSAGES['zh-CN'][key] ?? '')
      const same = en.length === zh.length && en.every((name, index) => name === zh[index])
      return same ? null : { key, en, zh }
    })
    .filter((entry) => entry !== null)
  expect(mismatched).toEqual([])
})

test('interpolation replaces known placeholders and leaves unknown braces alone', () => {
  expect(interpolate('{count} meetings for {name}', { count: 3, name: 'Ada' })).toBe('3 meetings for Ada')
  expect(interpolate('{count} meetings', {})).toBe('{count} meetings')
  expect(interpolate('plain text')).toBe('plain text')
})

test('translate resolves the active locale and falls back to English, then to the key', () => {
  const firstKey = enKeys[0] as MessageKey
  expect(translate('en', firstKey)).toBe(MESSAGES.en[firstKey])
  expect(translate('zh-CN', firstKey)).toBe(MESSAGES['zh-CN'][firstKey])

  // A locale without a dictionary falls back to English rather than throwing.
  expect(translate('zh-TW' as never, firstKey)).toBe(MESSAGES.en[firstKey])

  // A key missing from both catalogues degrades to the key itself.
  expect(translate('en', 'no.such.message' as MessageKey)).toBe('no.such.message')
})

test('privacy notices cover cloud processing and forwarding by approved assistants even with local models', () => {
  for (const keys of [
    ['onboarding.welcomeDescription', 'onboarding.welcomeFeaturePrivacy'],
    ['shell.privacyFirstBody'], ['labs.aboutParagraph'], ['models.networkNoteDefault'],
  ] as const) {
    const en = keys.map(key => translate('en', key)).join(' ')
    const zh = keys.map(key => translate('zh-CN', key)).join('')
    expect(en).toMatch(/cloud provider/i)
    expect(en).toMatch(/even with local models/i)
    expect(en).toMatch(/assistant(s| clients you approve) can send .* to other services/i)
    expect(zh).toContain('云服务商')
    expect(zh).toContain('即使使用本地模型，你授权的助手客户端也可以将获准访问的')
    expect(zh).toContain('发送给其他服务')
  }
  for (const key of [
    'onboarding.welcomeDescription', 'labs.aboutParagraph', 'summaries.summaryModelDescription', 'models.networkNoteDefault',
  ] as const) {
    expect(translate('en', key)).not.toMatch(/nothing leaves|all on your device|keep everything|entirely on your own machine/i)
    expect(translate('zh-CN', key)).not.toMatch(/任何数据离开|全部在你的设备上|将一切保留|完全在你自己的电脑上/)
  }
})

test('a missing Chinese entry still interpolates English, without reinterpreting user text', () => {
  const key = 'app.meetingDetectedTitle'
  const saved = MESSAGES['zh-CN'][key]
  try {
    delete MESSAGES['zh-CN'][key]
    expect(translate('zh-CN', key, { app: '文件 {app} $&' })).toBe('文件 {app} $& meeting detected')
  } finally {
    MESSAGES['zh-CN'][key] = saved
  }
  expect(translate('zh-CN', 'constructor' as MessageKey, {})).toBe('constructor')
})

test('dynamic choices resolve every catalogue leaf and all its named parameters in both languages', () => {
  const failures: string[] = []
  for (const { id } of LOCALES) {
    for (const key of enKeys as MessageKey[]) {
      const params = Object.fromEntries(placeholders(MESSAGES.en[key]).map(name => [name, `(${name})`]))
      const actual = translate(id, key, params)
      if (actual === key || placeholders(actual).length || Object.values(params).some(value => !actual.includes(value))) {
        failures.push(`${id}:${key}`)
      }
    }
  }
  expect(failures).toEqual([])
})

import {
  formatBadgeText,
  formatBadgeTitle,
  badgeUrgency,
  badgePalette,
} from './lib/badge.js'
import { computeDayTimes, getNextPrayer, getPrayerLabel, SALAH_IDS } from './lib/prayer.js'
import { getSettings, setDayCache } from './lib/storage.js'

const DEFAULT_ICON = {
  16: 'icons/icon16.png',
  48: 'icons/icon48.png',
  128: 'icons/icon128.png',
}

/** Solid purple square — moon hidden while countdown badge is shown */
const BADGE_ONLY_ICON = {
  16: 'icons/icon-empty16.png',
  48: 'icons/icon-empty48.png',
  128: 'icons/icon-empty128.png',
}

async function applyBadge(next, placeLabel, lang = 'ru') {
  const msUntil = Math.max(0, next.at.getTime() - Date.now())
  const text = formatBadgeText(msUntil)
  const title = formatBadgeTitle({
    prayerName: getPrayerLabel(next.id, lang),
    msUntil,
    placeLabel,
    lang,
  })
  const { bg, fg } = badgePalette(badgeUrgency(msUntil))

  await chrome.action.setIcon({ path: BADGE_ONLY_ICON })
  await chrome.action.setBadgeText({ text })
  await chrome.action.setBadgeBackgroundColor({ color: bg })
  try {
    await chrome.action.setBadgeTextColor({ color: fg })
  } catch {
    /* older Chromium */
  }
  await chrome.action.setTitle({ title })
}

async function resetIcon() {
  await chrome.action.setBadgeText({ text: '' })
  await chrome.action.setIcon({ path: DEFAULT_ICON })
}

async function clearNotifyAlarms() {
  const all = await chrome.alarms.getAll()
  await Promise.all(
    all
      .filter(
        (a) => a.name.startsWith('mikat-salah:') || a.name.startsWith('mikat-pre:'),
      )
      .map((a) => chrome.alarms.clear(a.name)),
  )
}

async function ensureTickAlarm() {
  const existing = await chrome.alarms.get('mikat-tick')
  if (!existing) {
    chrome.alarms.create('mikat-tick', { periodInMinutes: 1 })
  }
}

async function syncNotificationAlarms(settings, upcoming) {
  const now = Date.now()
  const desired = new Map()
  if (settings.notificationsEnabled) {
    const before = Number(settings.notifyBeforeMinutes) || 0
    for (const item of upcoming) {
      const when = item.ms
      if (when > now) {
        desired.set(`mikat-salah:${item.id}`, when)
        if (before > 0 && when - before * 60_000 > now) {
          desired.set(`mikat-pre:${item.id}`, when - before * 60_000)
        }
      }
    }
  }

  const all = await chrome.alarms.getAll()
  const existing = new Map()
  const toClear = []
  for (const a of all) {
    if (!a.name.startsWith('mikat-salah:') && !a.name.startsWith('mikat-pre:')) continue
    const target = desired.get(a.name)
    if (target == null || Math.abs(a.scheduledTime - target) > 1000) {
      toClear.push(a.name)
    } else {
      existing.set(a.name, a)
    }
  }

  if (toClear.length) {
    await Promise.all(toClear.map((name) => chrome.alarms.clear(name)))
  }

  for (const [name, when] of desired) {
    if (!existing.has(name)) {
      chrome.alarms.create(name, { when })
    }
  }
}

export async function refreshAll() {
  const settings = await getSettings()
  await ensureTickAlarm()

  if (!settings.coords) {
    await resetIcon()
    await chrome.action.setTitle({
      title: settings.lang === 'en' ? 'Mikat — set location' : 'Mikat — укажите локацию',
    })
    await clearNotifyAlarms()
    return
  }

  const { latitude, longitude } = settings.coords
  const now = new Date()
  const day = computeDayTimes({
    date: now,
    latitude,
    longitude,
    methodId: settings.methodId,
    asrMadhab: settings.asrMadhab,
  })
  const next = getNextPrayer({
    now,
    latitude,
    longitude,
    methodId: settings.methodId,
    asrMadhab: settings.asrMadhab,
  })

  await setDayCache({
    dateKey: day.dateKey,
    times: day.times,
    list: day.list,
    next: {
      id: next.id,
      labelRu: next.labelRu,
      iso: next.at.toISOString(),
      msUntil: next.at.getTime() - Date.now(),
    },
    updatedAt: Date.now(),
  })

  await applyBadge(next, settings.placeLabel, settings.lang)

  let upcoming = SALAH_IDS.map((id) => ({ id, ms: day.times[id].ms })).filter(
    (x) => x.ms > Date.now(),
  )
  if (upcoming.length === 0) {
    upcoming = [{ id: next.id, ms: next.at.getTime() }]
  }
  await syncNotificationAlarms(settings, upcoming)
}

chrome.runtime.onInstalled.addListener(() => {
  refreshAll()
})
chrome.runtime.onStartup.addListener(() => {
  refreshAll()
})

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === 'mikat-tick') {
    await refreshAll()
    return
  }
  const settings = await getSettings()
  if (!settings.notificationsEnabled) {
    await refreshAll()
    return
  }

  const isEn = settings.lang === 'en'
  if (alarm.name.startsWith('mikat-pre:')) {
    const id = alarm.name.split(':')[1]
    const label = getPrayerLabel(id, settings.lang)
    chrome.notifications.create(`pre-${id}-${Date.now()}`, {
      type: 'basic',
      iconUrl: 'icons/icon128.png',
      title: 'Mikat',
      message: isEn
        ? `${label} soon (in ${settings.notifyBeforeMinutes} min)`
        : `Скоро ${label} (через ${settings.notifyBeforeMinutes} мин)`,
    })
  }
  if (alarm.name.startsWith('mikat-salah:')) {
    const id = alarm.name.split(':')[1]
    const label = getPrayerLabel(id, settings.lang)
    chrome.notifications.create(`salah-${id}-${Date.now()}`, {
      type: 'basic',
      iconUrl: 'icons/icon128.png',
      title: 'Mikat',
      message: isEn ? `Prayer time: ${label}` : `Время намаза: ${label}`,
    })
  }
  await refreshAll()
})

chrome.notifications.onClicked.addListener(async () => {
  try {
    await chrome.action.openPopup()
  } catch {
    /* ignore */
  }
})

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'SETTINGS_CHANGED' || msg?.type === 'REFRESH') {
    refreshAll().then(() => sendResponse({ ok: true }))
    return true
  }
})

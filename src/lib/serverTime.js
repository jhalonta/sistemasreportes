/**
 * Official Peru (America/Lima) server time utility.
 * Prevents attendance time tampering by syncing against the web server HTTP Date header
 * (plus fallback public time API) and advancing with monotonic performance.now(),
 * so changing the phone's clock, date, or timezone cannot alter check-in/check-out times.
 */

const LIMA_TZ = 'America/Lima';

let synced = false;
let baseServerMs = Date.now();
let basePerfMs = typeof performance !== 'undefined' ? performance.now() : 0;
let initialDriftMs = 0;

/**
 * Syncs official UTC server time via same-origin HTTP Date header (zero CORS issues),
 * with fallback to WorldTimeAPI if the Date header is unavailable.
 */
export async function syncServerTime() {
  // 1. Same-origin HEAD request (Vercel / Nginx / Vite all return authoritative UTC Date header)
  try {
    const res = await fetch(`${window.location.origin}/favicon.ico?ts=${Date.now()}`, {
      method: 'HEAD',
      cache: 'no-store'
    });
    const dateHeader = res.headers.get('date');
    if (dateHeader) {
      const serverMs = Date.parse(dateHeader);
      if (!Number.isNaN(serverMs)) {
        baseServerMs = serverMs;
        basePerfMs = performance.now();
        initialDriftMs = Date.now() - serverMs;
        synced = true;
        return new Date(serverMs);
      }
    }
  } catch (err) {
    console.warn('Same-origin Date header sync failed, trying fallback:', err);
  }

  // 2. Fallback: public HTTPS time API
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    const res = await fetch('https://timeapi.io/api/time/current/zone?timeZone=America/Lima', {
      cache: 'no-store',
      signal: controller.signal
    });
    clearTimeout(timer);
    if (res.ok) {
      const json = await res.json();
      if (json?.dateTime) {
        // dateTime is in America/Lima (UTC-5, no DST in Peru)
        const serverMs = Date.parse(`${json.dateTime}-05:00`);
        if (!Number.isNaN(serverMs)) {
          baseServerMs = serverMs;
          basePerfMs = performance.now();
          initialDriftMs = Date.now() - serverMs;
          synced = true;
          return new Date(serverMs);
        }
      }
    }
  } catch (err) {
    console.warn('Fallback time API sync failed:', err);
  }

  return new Date();
}

/**
 * Returns the current authoritative Date using monotonic performance.now() delta
 * since the last sync, immune to mid-session phone clock edits.
 */
export function getSyncedNow() {
  if (!synced || typeof performance === 'undefined') {
    return new Date();
  }
  const elapsed = Math.max(0, performance.now() - basePerfMs);
  return new Date(baseServerMs + elapsed);
}

export function isServerTimeSynced() {
  return synced;
}

/**
 * Returns signed difference in minutes (deviceClock - serverClock).
 * Positive = phone clock is ahead; negative = phone clock is set behind.
 */
export function getDeviceClockDriftMinutes(referenceServerDate = null) {
  const serverMs = referenceServerDate
    ? referenceServerDate.getTime()
    : getSyncedNow().getTime();
  const driftMs = referenceServerDate ? (Date.now() - serverMs) : initialDriftMs;
  return Math.round(driftMs / 60000);
}

/**
 * Extracts exact date/time components in official Peru timezone (America/Lima),
 * completely independent of the device's configured timezone.
 */
export function getLimaParts(date = getSyncedNow()) {
  const d = date instanceof Date ? date : new Date(date);

  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: LIMA_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    weekday: 'short',
    hour12: false
  }).formatToParts(d);

  const get = (type) => parts.find((p) => p.type === type)?.value || '';

  const year = Number(get('year'));
  const month = Number(get('month'));
  const day = Number(get('day'));
  let hours = Number(get('hour'));
  if (hours === 24) hours = 0;
  const minutes = Number(get('minute'));
  const seconds = Number(get('second'));

  const weekdayMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  const dayOfWeek = weekdayMap[get('weekday')] ?? d.getDay();

  const pad = (n) => String(n).padStart(2, '0');
  const dateString = `${year}-${pad(month)}-${pad(day)}`;
  const dateFormatted = `${pad(day)}/${pad(month)}/${year}`;
  const timeString = `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`;
  const shortTime = `${pad(hours)}:${pad(minutes)}`;

  const displayDate = d.toLocaleDateString('es-PE', {
    timeZone: LIMA_TZ,
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric'
  });

  const displayTime = d.toLocaleTimeString('es-PE', {
    timeZone: LIMA_TZ,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  });

  return {
    year,
    month,
    day,
    hours,
    minutes,
    seconds,
    dayOfWeek,
    dateString,
    dateFormatted,
    timeString,
    shortTime,
    displayDate,
    displayTime
  };
}

export interface LocalTimezoneParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  dateKey: string;
  timeKey: string;
  hhmm: string;
}

export function isValidIanaTimeZone(tz: string): boolean {
  const clean = String(tz || '').trim();
  if (!clean) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: clean }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

export function normalizeTimezone(tz?: string | null, fallback = 'Asia/Kolkata'): string {
  const candidate = String(tz || '').trim();
  if (candidate && isValidIanaTimeZone(candidate)) return candidate;
  if (isValidIanaTimeZone(fallback)) return fallback;
  return 'UTC';
}

export function getLocalDatePartsInTimezone(date: Date, timeZone: string): LocalTimezoneParts {
  const tz = normalizeTimezone(timeZone, 'UTC');
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  const parts = fmt.formatToParts(date);
  const pick = (type: string, def: number) => Number(parts.find((p) => p.type === type)?.value ?? def);
  const year = pick('year', date.getUTCFullYear());
  const month = pick('month', date.getUTCMonth() + 1);
  const day = pick('day', date.getUTCDate());
  let hour = pick('hour', date.getUTCHours());
  if (hour === 24) hour = 0;
  const minute = pick('minute', date.getUTCMinutes());
  const second = pick('second', date.getUTCSeconds());

  const pad2 = (n: number) => String(n).padStart(2, '0');
  const hhmm = `${pad2(hour)}:${pad2(minute)}`;
  return {
    year,
    month,
    day,
    hour,
    minute,
    second,
    dateKey: `${year}-${pad2(month)}-${pad2(day)}`,
    timeKey: hhmm,
    hhmm,
  };
}

export interface ZonedLocalInput {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second?: number;
}

/**
 * Converts a calendar date + wall-clock HH:MM in `timeZone` into an exact UTC Date,
 * converging iteratively across DST boundaries.
 */
export function zonedLocalTimeToUtcDate(input: ZonedLocalInput, timeZone: string): Date;
export function zonedLocalTimeToUtcDate(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): Date;
export function zonedLocalTimeToUtcDate(
  arg1: number | ZonedLocalInput,
  arg2: number | string,
  arg3?: number,
  arg4?: number,
  arg5?: number,
  arg6?: string,
): Date {
  let year: number;
  let month: number;
  let day: number;
  let hour: number;
  let minute: number;
  let second = 0;
  let rawTz: string;

  if (typeof arg1 === 'object' && arg1 !== null) {
    year = arg1.year;
    month = arg1.month;
    day = arg1.day;
    hour = arg1.hour;
    minute = arg1.minute;
    second = arg1.second ?? 0;
    rawTz = String(arg2 || 'UTC');
  } else {
    year = Number(arg1);
    month = Number(arg2);
    day = Number(arg3);
    hour = Number(arg4);
    minute = Number(arg5);
    rawTz = String(arg6 || 'UTC');
  }

  const tz = normalizeTimezone(rawTz, 'UTC');
  const targetUtcAsIfUtc = Date.UTC(year, month - 1, day, hour, minute, second, 0);
  let guess = new Date(targetUtcAsIfUtc);

  for (let i = 0; i < 3; i++) {
    const actual = getLocalDatePartsInTimezone(guess, tz);
    const actualAsUtc = Date.UTC(actual.year, actual.month - 1, actual.day, actual.hour, actual.minute, actual.second, 0);
    const diffMs = targetUtcAsIfUtc - actualAsUtc;
    if (Math.abs(diffMs) < 1000) break;
    guess = new Date(guess.getTime() + diffMs);
  }
  return guess;
}

export function addDaysToCalendarDate(year: number, month: number, day: number, addDays: number): { year: number; month: number; day: number } {
  const dt = new Date(Date.UTC(year, month - 1, day + addDays, 12, 0, 0));
  return {
    year: dt.getUTCFullYear(),
    month: dt.getUTCMonth() + 1,
    day: dt.getUTCDate(),
  };
}

export function parseHHMM(
  raw?: string | null,
  fallbackOrHour: string | number = '09:00',
  fallbackMinute = 0,
): { hour: number; hours: number; minute: number; minutes: number; formatted: string } {
  const defaultH =
    typeof fallbackOrHour === 'number'
      ? fallbackOrHour
      : Number(String(fallbackOrHour).split(':')[0]) || 9;
  const defaultM =
    typeof fallbackOrHour === 'number'
      ? fallbackMinute
      : Number(String(fallbackOrHour).split(':')[1]) || 0;

  const match = String(raw || '').trim().match(/^(\d{1,2}):(\d{2})$/);
  const h = match ? Math.min(23, Math.max(0, Number(match[1]))) : Math.min(23, Math.max(0, defaultH));
  const m = match ? Math.min(59, Math.max(0, Number(match[2]))) : Math.min(59, Math.max(0, defaultM));
  return {
    hour: h,
    hours: h,
    minute: m,
    minutes: m,
    formatted: `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`,
  };
}

export function getChannelLocalDayStartIso(timeZone: string, nowDate: Date = new Date()): string {
  const parts = getLocalDatePartsInTimezone(nowDate, timeZone);
  return zonedLocalTimeToUtcDate(parts.year, parts.month, parts.day, 0, 0, timeZone).toISOString();
}

export interface ScheduleTimerSnapshot {
  timezone: string;
  local_date: string;
  local_time: string;
  local_hhmm: string;
  window_start: string;
  window_end: string;
  schedule_timer_time: string;
  within_window: boolean;
  next_trigger_at: string;
  next_trigger_local: string;
  seconds_until_next_trigger: number;
}

export function computeScheduleTimerSnapshot(params: {
  timezone?: string | null;
  publishWindowStart?: string | null;
  publishWindowEnd?: string | null;
  scheduleTimerTime?: string | null;
  now?: Date;
}): ScheduleTimerSnapshot {
  const now = params.now || new Date();
  const tz = normalizeTimezone(params.timezone, 'Asia/Kolkata');
  const local = getLocalDatePartsInTimezone(now, tz);
  const start = parseHHMM(params.publishWindowStart, '09:00');
  const end = parseHHMM(params.publishWindowEnd, '21:00');
  const triggerTarget = params.scheduleTimerTime
    ? parseHHMM(params.scheduleTimerTime, start.formatted)
    : start;

  const hhmm = local.timeKey;
  const withinWindow =
    start.formatted <= end.formatted
      ? hhmm >= start.formatted && hhmm <= end.formatted
      : hhmm >= start.formatted || hhmm <= end.formatted;

  let nextTriggerUtc = zonedLocalTimeToUtcDate(
    local.year,
    local.month,
    local.day,
    triggerTarget.hour,
    triggerTarget.minute,
    tz,
  );
  if (nextTriggerUtc.getTime() <= now.getTime()) {
    const tomorrow = addDaysToCalendarDate(local.year, local.month, local.day, 1);
    nextTriggerUtc = zonedLocalTimeToUtcDate(
      tomorrow.year,
      tomorrow.month,
      tomorrow.day,
      triggerTarget.hour,
      triggerTarget.minute,
      tz,
    );
  }

  const nextLocal = getLocalDatePartsInTimezone(nextTriggerUtc, tz);
  const secondsUntil = Math.max(0, Math.round((nextTriggerUtc.getTime() - now.getTime()) / 1000));

  return {
    timezone: tz,
    local_date: local.dateKey,
    local_time: `${local.timeKey}:${String(local.second).padStart(2, '0')}`,
    local_hhmm: hhmm,
    window_start: start.formatted,
    window_end: end.formatted,
    schedule_timer_time: triggerTarget.formatted,
    within_window: withinWindow,
    next_trigger_at: nextTriggerUtc.toISOString(),
    next_trigger_local: `${nextLocal.dateKey} ${nextLocal.timeKey}`,
    seconds_until_next_trigger: secondsUntil,
  };
}

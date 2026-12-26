// The time window of /scan, as the user types it: Jalali or Gregorian dates, Persian or Latin digits, in the bot's time
// zone (TZ_OFFSET_MIN, Tehran by default).

export interface ScanWindow {
  from: number | null; // ms; null = from the start of the token
  to: number | null; // ms; null = up to now
}

export type ScanArgs = { window: ScanWindow | null; limit: number | null } | { error: string };

export const latinDigits = (text: string): string =>
  text.replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0)).replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660));

export function jalaliToGregorian(jy: number, jm: number, jd: number): [number, number, number] {
  const y = jy + 1595;
  let days = -355668 + 365 * y + Math.floor(y / 33) * 8 + Math.floor(((y % 33) + 3) / 4) + jd + (jm < 7 ? (jm - 1) * 31 : (jm - 7) * 30 + 186);
  let gy = 400 * Math.floor(days / 146097);
  days %= 146097;
  if (days > 36524) {
    gy += 100 * Math.floor(--days / 36524);
    days %= 36524;
    if (days >= 365) days += 1;
  }
  gy += 4 * Math.floor(days / 1461);
  days %= 1461;
  if (days > 365) {
    gy += Math.floor((days - 1) / 365);
    days = (days - 1) % 365;
  }
  const leap = (gy % 4 === 0 && gy % 100 !== 0) || gy % 400 === 0;
  const lengths = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  let gd = days + 1;
  let gm = 0;
  while (gm < 11 && gd > lengths[gm]!) gd -= lengths[gm++]!;
  return [gy, gm + 1, gd];
}

export function gregorianToJalali(gy: number, gm: number, gd: number): [number, number, number] {
  const before = [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334];
  const gy2 = gm > 2 ? gy + 1 : gy;
  let days = 355666 + 365 * gy + Math.floor((gy2 + 3) / 4) - Math.floor((gy2 + 99) / 100) + Math.floor((gy2 + 399) / 400) + gd + before[gm - 1]!;
  let jy = -1595 + 33 * Math.floor(days / 12053);
  days %= 12053;
  jy += 4 * Math.floor(days / 1461);
  days %= 1461;
  if (days > 365) {
    jy += Math.floor((days - 1) / 365);
    days = (days - 1) % 365;
  }
  return days < 186 ? [jy, 1 + Math.floor(days / 31), 1 + (days % 31)] : [jy, 7 + Math.floor((days - 186) / 30), 1 + ((days - 186) % 30)];
}

const two = (n: number): string => String(n).padStart(2, '0');

/** "1405/10/05 14:30" in the given time zone. */
export function jalaliStamp(ts: number, offsetMin: number): string {
  const d = new Date(ts + offsetMin * 60_000);
  const [y, m, day] = gregorianToJalali(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
  return `${y}/${two(m)}/${two(day)} ${two(d.getUTCHours())}:${two(d.getUTCMinutes())}`;
}

type Day = [number, number, number]; // Gregorian
interface Moment {
  day?: Day;
  time?: [number, number];
}

/** A typed date (year first) as a Gregorian day, or null when there is no such day. */
function toDay(y: number, m: number, d: number): Day | null {
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  if (y >= 1300 && y < 1500) {
    const g = jalaliToGregorian(y, m, d);
    const back = gregorianToJalali(...g);
    return back[0] === y && back[1] === m && back[2] === d ? g : null;
  }
  if (y < 2000 || y > 2200) return null;
  return new Date(Date.UTC(y, m - 1, d)).getUTCDate() === d ? [y, m, d] : null;
}

const IGNORED = new Set(['ساعت', 'تاریخ', 'time', 'date', 'at']);
const FROM = new Set(['از', 'from', 'since']);
const BEFORE = new Set(['قبل', 'قبلاز', 'before']);
const UNTIL = new Set(['تا', 'الی', 'to', 'until', '-']);

/**
 * The words after the token: an optional number of wallets and at most two moments.
 *   nothing           → the whole history
 *   one moment        → everything before it (with "از" / "from": everything since it)
 *   two moments ("تا") → that range
 * A moment is a date, a time or both: a missing date is today (or the date of the other one), a missing time is the start of
 * the day for the beginning of a range and the end of the day for its end.
 */
export function parseScanArgs(words: string[], now: number, offsetMin: number): ScanArgs {
  const text = latinDigits(words.join(' '))
    .replace(/[\u200c\u200e\u200f،,]/g, ' ')
    .replace(/(\d{4}[/.-]\d{1,2}[/.-]\d{1,2})[Tt_–-](?=\d{1,2}:)/g, '$1 ')
    .replace(/\.\.|–|—/g, ' تا ');
  const moments: [Moment, Moment] = [{}, {}];
  let part = 0;
  let since = false;
  let before = false;
  let previous = '';
  let limit: number | null = null;
  const local = new Date(now + offsetMin * 60_000);
  const today: Day = [local.getUTCFullYear(), local.getUTCMonth() + 1, local.getUTCDate()];

  for (const word of text.split(/\s+/).filter(Boolean).map((w) => w.toLowerCase())) {
    const date = /^(\d{4})[/.-](\d{1,2})[/.-](\d{1,2})$/.exec(word);
    const time = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(word) ?? (previous === 'ساعت' ? /^(\d{1,2})$/.exec(word) : null);
    const relative = word === 'امروز' || word === 'today' ? 0 : word === 'دیروز' || word === 'yesterday' ? 1 : null;
    if (date || relative !== null) {
      let day: Day | null;
      if (date) day = toDay(Number(date[1]), Number(date[2]), Number(date[3]));
      else {
        const d = new Date(Date.UTC(today[0], today[1] - 1, today[2] - relative!));
        day = [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()];
      }
      if (!day) return { error: `تاریخ «${word}» درست نیست (سال/ماه/روز، مثل 1405/10/05 یا 2026-12-26)` };
      if (moments[part]!.day) {
        if (part === 1) return { error: 'حداکثر دو تاریخ می‌شود داد (از … تا …)' };
        part = 1;
      }
      moments[part]!.day = day;
    } else if (time) {
      const h = Number(time[1]);
      const min = Number(time[2] ?? 0);
      if (h > 23 || min > 59) return { error: `ساعت «${word}» درست نیست (00:00 تا 23:59)` };
      if (moments[part]!.time) {
        if (part === 1) return { error: 'حداکثر دو ساعت می‌شود داد (از … تا …)' };
        part = 1;
      }
      moments[part]!.time = [h, min];
    } else if (/^\d{1,3}$/.test(word)) limit = Number(word);
    else if (UNTIL.has(word)) {
      if (moments[0].day || moments[0].time) part = 1;
      else {
        before = true; // "تا X" alone = everything before X
        since = false;
      }
    } else if (FROM.has(word)) {
      if (!BEFORE.has(previous)) since = true; // «قبل از» is "before"
    } else if (BEFORE.has(word)) before = true;
    else if (!IGNORED.has(word)) return { error: `«${word}» را نفهمیدم` };
    previous = word;
  }

  const [a, b] = moments;
  const given = (m: Moment): boolean => m.day !== undefined || m.time !== undefined;
  const at = (m: Moment, fallback: Day, end: boolean): number => {
    const [y, mo, d] = m.day ?? fallback;
    const [h, min] = m.time ?? (end ? [23, 59] : [0, 0]);
    return Date.UTC(y, mo - 1, d, h, min, end ? 59 : 0) - offsetMin * 60_000;
  };
  if (!given(a)) return { window: null, limit };
  let from: number | null = null;
  let to: number | null = null;
  if (given(b)) {
    from = at(a, b.day ?? today, false);
    to = at(b, a.day ?? today, true);
  } else if (since && !before) from = at(a, today, false);
  else to = at(a, today, true);
  if (from !== null && from >= now) return { error: 'زمان شروع هنوز نرسیده است' };
  if (from !== null && to !== null && from >= to) return { error: 'زمان شروع باید قبل از زمان پایان باشد' };
  if (to !== null && to >= now) to = null;
  return { window: from === null && to === null ? null : { from, to }, limit };
}

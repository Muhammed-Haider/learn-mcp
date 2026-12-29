// The months a report covers. `year` and `firstMonth` say where it starts.
//
// MONTHS ARE COUNTED FROM JANUARY OF `year`: 1 is that January, 13 the next
// one. So the same month of two years stays apart, and in the reports stored
// before step 14, which all cover a calendar year, 1 to 12 mean what they did.
export type Period = { year: number; firstMonth: number; monthCount: number };

export const MAX_MONTHS = 60;
// More than this, and the user is asked first.
const ASK_ABOVE_MONTHS = 12;

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

export const calendarYear = (year: number): Period => ({ year, firstMonth: 1, monthCount: 12 });

// From "2025-03" and "2026-08", both included.
export function periodBetween(start: string, end: string): Period {
  const [year, firstMonth] = start.split("-").map(Number) as [number, number];
  const [endYear, endMonth] = end.split("-").map(Number) as [number, number];
  return { year, firstMonth, monthCount: (endYear - year) * 12 + endMonth - firstMonth + 1 };
}

export const isLong = (period: Period): boolean => period.monthCount > ASK_ABOVE_MONTHS;
export const isCalendarYear = (period: Period): boolean => period.firstMonth === 1 && period.monthCount === 12;

const split = (year: number, month: number) => ({ year: year + Math.floor((month - 1) / 12), month: ((month - 1) % 12) + 1 });

// "2026-01"
export function monthCode(year: number, month: number): string {
  const m = split(year, month);
  return `${m.year}-${String(m.month).padStart(2, "0")}`;
}
// "January 2026"
export function monthName(year: number, month: number): string {
  const m = split(year, month);
  return `${MONTHS[m.month - 1]} ${m.year}`;
}

export function periodMonths(p: Period): { start_month: string; end_month: string } {
  return { start_month: monthCode(p.year, p.firstMonth), end_month: monthCode(p.year, p.firstMonth + p.monthCount - 1) };
}

// "2026", "March 2026" or "March 2025 to August 2026"
export function periodInWords(p: Period): string {
  if (isCalendarYear(p)) return String(p.year);
  const first = monthName(p.year, p.firstMonth);
  return p.monthCount === 1 ? first : `${first} to ${monthName(p.year, p.firstMonth + p.monthCount - 1)}`;
}

// Tiện ích năm học dạng "YYYY-(YYYY+1)" (vd "2026-2027"):
// từ tháng 8 trở đi tính sang năm học mới, trước tháng 8 vẫn thuộc năm học cũ.
const SCHOOL_YEAR_RE = /^(\d{4})-(\d{4})$/;

const isValidSchoolYear = (v: unknown): v is string => {
  if (typeof v !== 'string') return false;
  const m = SCHOOL_YEAR_RE.exec(v.trim());
  return !!m && Number(m[2]) === Number(m[1]) + 1;
};

export function currentSchoolYear(d: Date = new Date()): string {
  const y = d.getFullYear();
  const start = d.getMonth() + 1 >= 8 ? y : y - 1;
  return `${start}-${start + 1}`;
}

export function schoolYearOptions(extra: (string | null | undefined)[] = []): string[] {
  const start = Number(currentSchoolYear().slice(0, 4));
  const set = new Set<string>();
  for (let delta = -2; delta <= 2; delta++) {
    set.add(`${start + delta}-${start + delta + 1}`);
  }
  for (const x of extra) {
    if (isValidSchoolYear(x)) set.add(x.trim());
  }
  return [...set].sort((a, b) => b.localeCompare(a));
}

export function yearsIn(items: { school_year?: string | null }[]): string[] {
  const set = new Set<string>();
  for (const it of items) {
    const s = typeof it?.school_year === 'string' ? it.school_year.trim() : '';
    if (s) set.add(s);
  }
  return [...set].sort((a, b) => b.localeCompare(a));
}

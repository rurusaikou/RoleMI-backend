const DAY = /^\d{4}-\d{2}-\d{2}$/;

export function validDateRange(from, to, maxDays = 366) {
  // Lexical comparison is safe after enforcing zero-padded ISO date format.
  // The UTC calculation makes the inclusive day count independent of DST.
  if (!DAY.test(from) || !DAY.test(to) || from > to) return false;
  const days = Math.floor((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000) + 1;
  return days >= 1 && days <= maxDays;
}

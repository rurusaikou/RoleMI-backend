export function percentage(numerator, denominator) {
  return denominator ? Number((100 * numerator / denominator).toFixed(2)) : null;
}

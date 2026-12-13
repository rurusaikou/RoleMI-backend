export function percentage(numerator, denominator) {
  // NULL means “not computable”; returning 0 would falsely imply a measured 0%.
  return denominator ? Number((100 * numerator / denominator).toFixed(2)) : null;
}

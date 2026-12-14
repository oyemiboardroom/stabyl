export function lineTotals(lines = []) {
  const debits = lines.reduce((s, l) => s + (Number(l.debit) || 0), 0);
  const credits = lines.reduce((s, l) => s + (Number(l.credit) || 0), 0);
  return { debits: Math.round(debits * 100) / 100, credits: Math.round(credits * 100) / 100 };
}

export function isBalanced(lines = []) {
  const { debits, credits } = lineTotals(lines);
  return Math.abs(debits - credits) < 0.005;
}

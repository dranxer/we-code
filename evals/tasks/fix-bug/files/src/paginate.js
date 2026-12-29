export function pageCount(total, size) {
  return Math.floor(total / size);
}

export function page(items, number, size) {
  if (number < 1 || number > pageCount(items.length, size)) return [];
  return items.slice((number - 1) * size, number * size);
}

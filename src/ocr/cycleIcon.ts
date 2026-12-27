/** The reader can count the circular arrow as a 5. Require a separate, hollow icon and one fewer visible digit. */
export function hasExtraDigit({ data, width, height }: ImageData, digits: number): boolean {
  const ink = (x: number, y: number) => data[(y * width + x) * 4 + 2] >= 140;
  const minInk = Math.max(2, Math.round(height * 0.12));
  const spans: { left: number; width: number }[] = [];
  let left = 0;
  for (let x = 0; x <= width; x++) {
    let count = 0;
    if (x < width) for (let y = 0; y < height; y++) if (ink(x, y)) count++;
    if (count >= minInk) continue;
    if (x - left > height * 0.18) spans.push({ left, width: x - left });
    left = x + 1;
  }
  if (spans.length !== digits || spans.length < 2) return false;
  const icon = spans[0];
  const gap = spans[1].left - icon.left - icon.width;
  if (icon.width < height * 0.6 || gap < icon.width * 0.25 || gap > icon.width * 0.8) return false;
  if (spans.slice(1).some((s) => s.width < icon.width * 0.3 || s.width > icon.width * 0.8)) return false;

  let rows = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < icon.width; x++) {
      if (!ink(icon.left + x, y)) continue;
      rows++;
      break;
    }
  }
  if (icon.width < rows * 0.85 || icon.width > rows * 1.2) return false;
  const center = icon.left + Math.floor(icon.width / 2);
  for (let y = Math.floor(height * 0.4); y < height * 0.6; y++) if (ink(center, y)) return false;
  return true;
}

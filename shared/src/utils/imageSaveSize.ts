/** Size presets for the saved-image pixel budget; the label is the screen class it matches. */
export const IMAGE_SAVE_PIXEL_PRESETS = [
  { label: 'HD 720p', pixels: 1280 * 720 },
  { label: 'FHD 1080p', pixels: 1920 * 1080 },
  { label: 'QHD 1440p', pixels: 2560 * 1440 },
  { label: '4K UHD', pixels: 3840 * 2160 },
] as const;

export const IMAGE_SAVE_MAX_PIXELS_LIMITS = { min: 100_000, max: 268_000_000 } as const;

/** Shrink to fit a total pixel count, keeping the aspect ratio; never enlarges. Same budget for any ratio or orientation. */
export function fitImageToPixelLimit(width: number, height: number, maxPixels: number): { width: number; height: number } {
  const scale = Math.sqrt(Math.max(1, maxPixels) / (width * height));
  if (!(scale < 1)) return { width, height };
  // Floor keeps the result at or under the budget.
  return { width: Math.max(1, Math.floor(width * scale)), height: Math.max(1, Math.floor(height * scale)) };
}

/** 8294400 → "8.3MP". */
export function formatMegapixels(pixels: number): string {
  return `${(pixels / 1_000_000).toFixed(1)}MP`;
}

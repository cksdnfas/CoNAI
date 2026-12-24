import type { AppearanceThemeSettings } from '@conai/shared'
import {
  APPEARANCE_PRESETS,
  DEFAULT_APPEARANCE_THEME,
  DENSITY_PRESETS,
  FONT_PRESETS,
  GLASS_PRESETS,
  RADIUS_PRESETS,
  SHADOW_PRESETS,
  SURFACE_PRESETS,
  type SurfacePalette,
} from './appearance-presets'
import {
  ensureDarkerTone,
  ensureTextContrast,
  getContrastTextColor,
  mixColors,
  resolveThemeMode,
  toAlphaColor,
} from './appearance-color-utils'

/** Minimum CIE L* step between the page background and surface-low for derived light palettes. */
const LIGHT_PLINTH_STEP = 3.5

const CUSTOM_SANS_FONT_ALIAS = 'CoNAI Uploaded Sans'
const CUSTOM_MONO_FONT_ALIAS = 'CoNAI Uploaded Mono'

const BODY_FONT_WEIGHT_VALUES = {
  regular: '400',
  medium: '500',
} as const

const EMPHASIS_FONT_WEIGHT_VALUES = {
  standard: {
    medium: '500',
    semibold: '600',
    bold: '700',
    extrabold: '800',
  },
  bold: {
    medium: '600',
    semibold: '700',
    bold: '800',
    extrabold: '900',
  },
} as const

const IMAGE_TILE_RADIUS_VALUES: Record<AppearanceThemeSettings['imageTileRadius'], string> = {
  theme: 'max(0px, calc(var(--radius) - 4px))',
  none: '0px',
  small: '4px',
  medium: '8px',
  large: '16px',
}

export function resolveAppearanceColors(appearance: AppearanceThemeSettings) {
  if (appearance.accentPreset === 'custom') {
    return {
      primary: appearance.customPrimaryColor,
      secondary: appearance.customSecondaryColor,
    }
  }

  const preset = APPEARANCE_PRESETS[appearance.accentPreset]
  return {
    primary: preset.primary,
    secondary: preset.secondary,
  }
}

export function resolveCustomSurfaceToneColors(appearance: Pick<AppearanceThemeSettings,
  'themeMode' |
  'customSurfaceBackgroundColor' |
  'customSurfaceLowestColor' |
  'customSurfaceLowColor' |
  'customSurfaceContainerColor'
>) {
  const mode = resolveThemeMode(appearance.themeMode)
  const background = appearance.customSurfaceBackgroundColor
  const tintBase = mode === 'light' ? '#ffffff' : '#050505'
  const derivedLow = mixColors(background, appearance.customSurfaceContainerColor, 0.62)

  return {
    surfaceLowest: appearance.customSurfaceLowestColor ?? mixColors(background, tintBase, mode === 'light' ? 0.04 : 0.08),
    // Light plinths step down from the page (see the .light ramp in index.css); a derived low that lands within
    // LIGHT_PLINTH_STEP of the background is pushed down so Section / EmptyState / tiles stay visible.
    surfaceLow: appearance.customSurfaceLowColor
      ?? (mode === 'light' ? ensureDarkerTone(background, derivedLow, LIGHT_PLINTH_STEP, getContrastTextColor(background)) : derivedLow),
  }
}

function buildCustomSurfacePalette(appearance: AppearanceThemeSettings, mode: 'dark' | 'light'): SurfacePalette {
  const background = appearance.customSurfaceBackgroundColor
  const { surfaceLowest, surfaceLow } = resolveCustomSurfaceToneColors(appearance)
  const surfaceContainer = appearance.customSurfaceContainerColor
  const surfaceHigh = appearance.customSurfaceHighColor
  const tintBase = mode === 'light' ? '#ffffff' : '#050505'
  const foreground = getContrastTextColor(background)
  const cardForeground = getContrastTextColor(surfaceContainer)
  const accentForeground = getContrastTextColor(surfaceHigh)

  return {
    background,
    foreground,
    card: surfaceContainer,
    cardForeground,
    muted: mixColors(surfaceContainer, background, mode === 'light' ? 0.22 : 0.18),
    mutedForeground: mixColors(foreground, background, mode === 'light' ? 0.46 : 0.34),
    accent: mixColors(surfaceHigh, tintBase, mode === 'light' ? 0.26 : 0.1),
    accentForeground,
    border: toAlphaColor(mixColors(surfaceHigh, foreground, 0.35), mode === 'light' ? 0.18 : 0.22),
    input: mixColors(background, surfaceContainer, 0.48),
    surfaceLowest,
    surfaceLow,
    surfaceContainer,
    surfaceHigh,
    surfaceHighest: mixColors(surfaceHigh, tintBase, mode === 'light' ? 0.16 : 0.22),
    surfaceBright: mixColors(surfaceHigh, '#ffffff', mode === 'light' ? 0.28 : 0.16),
  }
}

export function resolveSurfacePalette(appearance: AppearanceThemeSettings) {
  const mode = resolveThemeMode(appearance.themeMode)
  if (appearance.surfacePreset === 'custom') {
    return buildCustomSurfacePalette(appearance, mode)
  }

  return SURFACE_PRESETS[appearance.surfacePreset].modes[mode]
}

export function buildAppearanceVariables(appearance: AppearanceThemeSettings) {
  const mode = resolveThemeMode(appearance.themeMode)
  const { primary, secondary } = resolveAppearanceColors(appearance)
  const surfacePalette = resolveSurfacePalette(appearance)
  const primaryForeground = getContrastTextColor(primary)
  const secondaryForeground = getContrastTextColor(secondary)
  const ring = mode === 'light' ? primary : secondary
  const tintBase = mode === 'light' ? '#ffffff' : '#0e0e0e'
  const secondaryTintRatio = mode === 'light' ? 0.38 : 0.18
  const glassPreset = GLASS_PRESETS[appearance.glassPreset]
  const shadowPreset = SHADOW_PRESETS[appearance.shadowPreset]
  const densityPreset = DENSITY_PRESETS[appearance.density]
  const fontPreset = FONT_PRESETS[appearance.fontPreset]
  const bodyFontWeight = BODY_FONT_WEIGHT_VALUES[appearance.bodyFontWeightPreset]
  const emphasisFontWeight = EMPHASIS_FONT_WEIGHT_VALUES[appearance.emphasisFontWeightPreset]
  const baseFontFamily = appearance.fontPreset === 'custom' ? appearance.customFontFamily.trim() || fontPreset.fontFamily : fontPreset.fontFamily
  const baseMonoFamily = appearance.fontPreset === 'custom' ? appearance.customMonoFontFamily.trim() || fontPreset.monoFamily : fontPreset.monoFamily
  const fontFamily = appearance.fontPreset === 'custom' && appearance.customFontUrl
    ? `'${CUSTOM_SANS_FONT_ALIAS}', ${baseFontFamily}`
    : baseFontFamily
  const monoFamily = appearance.fontPreset === 'custom' && appearance.customMonoFontUrl
    ? `'${CUSTOM_MONO_FONT_ALIAS}', ${baseMonoFamily}`
    : baseMonoFamily
  const shadowBase = mode === 'light' ? '#6b5146' : '#050505'

  // 작은 보조 텍스트도 모든 면(가장 짙은 surface-highest 포함)에서 4.5:1 이상 읽히게 한다.
  const textBackgrounds = [surfacePalette.background, surfacePalette.surfaceLow, surfacePalette.surfaceHigh, surfacePalette.surfaceHighest]
  const mutedForeground = ensureTextContrast(surfacePalette.mutedForeground, textBackgrounds, 4.5, surfacePalette.foreground)
  // 라이트 모드의 secondary는 채움용 옅은 색이라 글자로 쓰면 안 보인다. 글자용은 primary에서 따로 만든다.
  const secondaryText = ensureTextContrast(mode === 'light' ? primary : secondary, textBackgrounds, 4.5, surfacePalette.foreground)
  // The accent as text (current page, links, selected labels): readable on every surface including surface-high/highest.
  const primaryText = ensureTextContrast(primary, [...textBackgrounds, mixColors(surfacePalette.background, primary, 0.16)], 4.5, surfacePalette.foreground)
  const badgeBackgrounds = [surfacePalette.background, surfacePalette.surfaceLow, surfacePalette.surfaceContainer]
  const positiveBadge = ensureTextContrast(appearance.positiveBadgeColor, badgeBackgrounds, 4.5, surfacePalette.foreground)
  const negativeBadge = ensureTextContrast(appearance.negativeBadgeColor, badgeBackgrounds, 4.5, surfacePalette.foreground)
  const autoBadge = ensureTextContrast(appearance.autoBadgeColor, badgeBackgrounds, 4.5, surfacePalette.foreground)
  const ratingBadge = ensureTextContrast(appearance.ratingBadgeColor, badgeBackgrounds, 4.5, surfacePalette.foreground)

  return {
    '--radius': RADIUS_PRESETS[appearance.radiusPreset].radius,
    '--background': surfacePalette.background,
    '--foreground': surfacePalette.foreground,
    '--card': surfacePalette.card,
    '--card-foreground': surfacePalette.cardForeground,
    '--muted': surfacePalette.muted,
    '--muted-foreground': mutedForeground,
    '--accent': surfacePalette.accent,
    '--accent-foreground': surfacePalette.accentForeground,
    '--border': surfacePalette.border,
    '--input': surfacePalette.input,
    '--surface-lowest': surfacePalette.surfaceLowest,
    '--surface-low': surfacePalette.surfaceLow,
    '--surface-container': surfacePalette.surfaceContainer,
    '--surface-high': surfacePalette.surfaceHigh,
    '--surface-highest': surfacePalette.surfaceHighest,
    '--surface-bright': surfacePalette.surfaceBright,
    '--primary': primary,
    '--primary-foreground': primaryForeground,
    '--secondary': secondary,
    '--secondary-foreground': secondaryForeground,
    '--secondary-text': secondaryText,
    '--primary-text': primaryText,
    '--ring': ring,
    '--theme-primary-soft': mixColors(primary, tintBase, 0.82),
    '--theme-secondary-soft': mixColors(secondary, tintBase, secondaryTintRatio),
    '--theme-shell-surface': toAlphaColor(surfacePalette.background, glassPreset.headerAlpha),
    '--theme-floating-surface': toAlphaColor(surfacePalette.surfaceContainer, glassPreset.floatingAlpha),
    '--theme-shell-border': toAlphaColor(secondary, mode === 'light' ? 0.18 : 0.12),
    '--theme-floating-border': toAlphaColor(secondary, mode === 'light' ? 0.22 : 0.16),
    '--theme-header-blur': `${glassPreset.blur + 6}px`,
    '--theme-floating-blur': `${glassPreset.blur}px`,
    '--theme-floating-backdrop-filter': glassPreset.floatingAlpha >= 0.96 ? 'none' : `blur(${glassPreset.blur}px)`,
    '--theme-card-shadow': `0 0 ${shadowPreset.cardBlur}px ${toAlphaColor(shadowBase, shadowPreset.cardOpacity)}`,
    '--theme-list-shadow': `0 0 ${shadowPreset.listBlur}px ${toAlphaColor(shadowBase, shadowPreset.listOpacity)}`,
    '--theme-floating-shadow': `0 0 ${shadowPreset.floatingBlur}px ${toAlphaColor(shadowBase, shadowPreset.floatingOpacity)}`,
    '--theme-shell-header-height': densityPreset.shellHeaderHeight,
    '--theme-shell-inline-padding': densityPreset.shellInlinePadding,
    '--theme-shell-main-padding-bottom': densityPreset.shellMainPaddingBottom,
    '--theme-card-padding-x': densityPreset.cardPaddingX,
    '--theme-card-padding-y': densityPreset.cardPaddingY,
    '--theme-card-gap': densityPreset.cardGap,
    '--theme-field-gap': densityPreset.fieldGap,
    '--theme-control-height': densityPreset.controlHeight,
    '--theme-control-padding-x': densityPreset.controlPaddingX,
    '--theme-panel-padding-x': densityPreset.panelPaddingX,
    '--theme-panel-padding-y': densityPreset.panelPaddingY,
    '--theme-drawer-header-padding-x': densityPreset.drawerHeaderPaddingX,
    '--theme-drawer-header-padding-y': densityPreset.drawerHeaderPaddingY,
    '--theme-drawer-body-padding-x': densityPreset.drawerBodyPaddingX,
    '--theme-drawer-body-padding-y': densityPreset.drawerBodyPaddingY,
    '--theme-selection-bar-padding-x': densityPreset.selectionBarPaddingX,
    '--theme-selection-bar-padding-y': densityPreset.selectionBarPaddingY,
    '--font-sans': fontFamily,
    '--font-mono': monoFamily,
    '--theme-body-font-weight': bodyFontWeight,
    '--font-weight-medium': emphasisFontWeight.medium,
    '--font-weight-semibold': emphasisFontWeight.semibold,
    '--font-weight-bold': emphasisFontWeight.bold,
    '--font-weight-extrabold': emphasisFontWeight.extrabold,
    '--theme-ui-scale': `${appearance.fontScalePercent / 100}`,
    '--theme-text-scale': `${appearance.textScalePercent / 100}`,
    '--theme-selection-outline-width': `${appearance.selectionOutlineWidth}px`,
    '--theme-selection-outline-width-strong': `calc(${appearance.selectionOutlineWidth}px + 1px)`,
    '--theme-image-gap': `${0.75 * (appearance.imageListGap ?? DEFAULT_APPEARANCE_THEME.imageListGap) / DEFAULT_APPEARANCE_THEME.imageListGap}rem`,
    '--theme-image-tile-radius': IMAGE_TILE_RADIUS_VALUES[appearance.imageTileRadius] ?? IMAGE_TILE_RADIUS_VALUES.theme,
    '--theme-image-hover-opacity': appearance.imageHoverEffect === 'dim' ? '0.85' : '1',
    '--theme-image-hover-scale': appearance.imageHoverEffect === 'zoom' ? '1.04' : '1',
    '--theme-sensitive-blur': `${appearance.sensitiveBlurPx ?? 40}px`,
    '--theme-sensitive-thumbnail-blur': 'calc(var(--theme-sensitive-blur) * 0.4)',
    '--theme-badge-positive': positiveBadge,
    '--theme-badge-positive-soft': toAlphaColor(positiveBadge, mode === 'light' ? 0.12 : 0.14),
    '--theme-badge-negative': negativeBadge,
    '--theme-badge-negative-soft': toAlphaColor(negativeBadge, mode === 'light' ? 0.12 : 0.14),
    '--theme-badge-auto': autoBadge,
    '--theme-badge-auto-soft': toAlphaColor(autoBadge, mode === 'light' ? 0.12 : 0.14),
    '--theme-badge-rating': ratingBadge,
    '--theme-badge-rating-soft': toAlphaColor(ratingBadge, mode === 'light' ? 0.12 : 0.14),
  }
}

const activeUploadedFontFaces = new Map<string, { url: string; face: FontFace }>()

function ensureUploadedFontFaceLoaded(alias: string, url: string | null | undefined) {
  if (!url || typeof window === 'undefined' || typeof FontFace === 'undefined' || typeof document === 'undefined') {
    return
  }

  const current = activeUploadedFontFaces.get(alias)
  if (current?.url === url) {
    return
  }

  if (current) {
    document.fonts.delete(current.face)
    activeUploadedFontFaces.delete(alias)
  }

  const nextFace = new FontFace(alias, `url("${url}")`)
  activeUploadedFontFaces.set(alias, { url, face: nextFace })
  void nextFace.load()
    .then((loadedFace) => {
      if (activeUploadedFontFaces.get(alias)?.face === loadedFace) document.fonts.add(loadedFace)
    })
    .catch(() => {
      // Ignore preview font load failures; the fallback stack still renders.
      if (activeUploadedFontFaces.get(alias)?.face === nextFace) activeUploadedFontFaces.delete(alias)
    })
}

export type AppFontFace = { family: string; src: string; weight?: string; style?: string; unicodeRange?: string }

/** The font files behind the families named in `stack` (bundled and uploaded), for a frame that has its own document. */
export function listAppFontFaces(stack: string): AppFontFace[] {
  const faces: AppFontFace[] = []
  const absolute = (url: string, base: string | null) => `url("${new URL(url, base ?? document.baseURI).href}")`
  for (const sheet of document.styleSheets) {
    let rules: CSSRuleList
    try { rules = sheet.cssRules } catch { continue } // a sheet of another origin
    for (const rule of rules) {
      if (!(rule instanceof CSSFontFaceRule)) continue
      const read = (name: string) => rule.style.getPropertyValue(name).trim()
      const family = read('font-family').replace(/["']/g, '')
      if (!family || !stack.includes(family)) continue
      faces.push({
        family,
        src: read('src').replace(/url\(\s*["']?([^"')]+)["']?\s*\)/g, (_match, url: string) => absolute(url, sheet.href)),
        weight: read('font-weight') || undefined,
        style: read('font-style') || undefined,
        unicodeRange: read('unicode-range') || undefined,
      })
    }
  }
  for (const [family, { url }] of activeUploadedFontFaces) if (stack.includes(family)) faces.push({ family, src: absolute(url, null) })
  return faces
}

export function applyAppearanceTheme(appearance: AppearanceThemeSettings) {
  if (typeof document === 'undefined') {
    return
  }

  const root = document.documentElement
  const mode = resolveThemeMode(appearance.themeMode)
  root.classList.toggle('light', mode === 'light')
  root.classList.toggle('dark', mode === 'dark')
  root.classList.toggle('reduce-motion', appearance.reduceMotion === true)

  if (appearance.fontPreset === 'custom') {
    ensureUploadedFontFaceLoaded(CUSTOM_SANS_FONT_ALIAS, appearance.customFontUrl)
    ensureUploadedFontFaceLoaded(CUSTOM_MONO_FONT_ALIAS, appearance.customMonoFontUrl)
  }

  const variables = buildAppearanceVariables(appearance)
  for (const [key, value] of Object.entries(variables)) {
    root.style.setProperty(key, value)
  }
}

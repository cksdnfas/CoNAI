import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { Slot } from "radix-ui"

import { cn } from "@/lib/utils"

/** Pressed look for toggle buttons (IconButton `active` sets data-pressed="true" + aria-pressed). */
const PRESSED_TINT =
  "data-[pressed=true]:bg-primary/12 data-[pressed=true]:text-primary-text data-[pressed=true]:hover:bg-primary/16 data-[pressed=true]:hover:text-primary-text"

/**
 * Touch hit area: on a coarse pointer a key smaller than 40px grows an invisible 40x40 target (an ::after centred on it,
 * never smaller than the key itself), so nothing visible or in the layout changes. It needs a positioned box: `relative` is
 * set with zero specificity, so any position utility on the key (absolute, sm:fixed, sticky) wins. Two small keys closer
 * than 40px overlap there: the one later in the DOM wins the overlap. An `overflow-hidden` key would clip it.
 */
const TOUCH_TARGET = cn(
  "pointer-coarse:[:where(&)]:relative",
  "pointer-coarse:after:absolute pointer-coarse:after:top-1/2 pointer-coarse:after:left-1/2 pointer-coarse:after:size-full pointer-coarse:after:min-h-10 pointer-coarse:after:min-w-10 pointer-coarse:after:-translate-x-1/2 pointer-coarse:after:-translate-y-1/2",
)

const buttonVariants = cva(
  "inline-flex shrink-0 items-center justify-center gap-2 rounded-sm text-sm font-medium whitespace-nowrap cursor-pointer transition duration-150 outline-none focus-visible:ring-[3px] focus-visible:ring-ring/40 disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        /**
         * Primary CTA: one per view. Solid primary (text uses the contrast-picked primary-foreground) with a secondary
         * top highlight standing in for the preset's gradient; kept in box-shadow so a bg-* override still replaces the fill.
         * Disabled drops to a quiet neutral fill (a half-faded orange reads as mud); `aria-busy` keeps the orange while it works.
         */
        default:
          "bg-primary text-primary-foreground shadow-[inset_0_1px_0_color-mix(in_srgb,var(--secondary)_45%,transparent)] hover:brightness-108 hover:shadow-[inset_0_1px_0_color-mix(in_srgb,var(--secondary)_55%,transparent)] [&:disabled:not([aria-busy=true])]:bg-fill [&:disabled:not([aria-busy=true])]:text-muted-foreground [&:disabled:not([aria-busy=true])]:opacity-100 [&:disabled:not([aria-busy=true])]:shadow-none",
        destructive:
          "bg-destructive-soft text-destructive-soft-foreground hover:brightness-110 focus-visible:ring-destructive/25",
        /** Delete in editor footers and rows: red icon/text, no fill until hover, so it never outweighs Save. */
        "destructive-ghost":
          "text-destructive hover:bg-destructive/10 hover:text-destructive aria-expanded:bg-destructive/10 focus-visible:ring-destructive/25",
        /** Default non-primary action: tonal fill, no border. Steps up one tone on a surface-high parent (popover, Panel tone=high). */
        secondary: cn(
          "ui-tone-secondary text-foreground hover:bg-surface-highest hover:text-foreground aria-expanded:bg-surface-highest data-[state=open]:bg-surface-highest in-data-[surface=high]:hover:bg-surface-bright",
          PRESSED_TINT,
        ),
        /** Lowest-emphasis filled action for dense toolbars and sidebars. Translucent, so it reads on any surface tone. */
        subtle: cn(
          "bg-foreground/5 text-muted-foreground hover:bg-foreground/10 hover:text-foreground aria-expanded:bg-foreground/10 aria-expanded:text-foreground",
          PRESSED_TINT,
        ),
        /** Icon toolbars and inline actions: no fill until hover (translucent wash, reads on any surface). */
        ghost: cn(
          "text-muted-foreground hover:bg-fill hover:text-foreground aria-expanded:bg-fill aria-expanded:text-foreground aria-[current=location]:font-semibold aria-[current=location]:text-foreground",
          PRESSED_TINT,
        ),
        /** A key in a SegmentedControl tray; selection is semantic, never a caller-supplied fill. */
        segment:
          "text-muted-foreground hover:bg-fill hover:text-foreground aria-pressed:bg-background aria-pressed:text-foreground aria-pressed:shadow-key aria-pressed:hover:bg-background aria-selected:bg-background aria-selected:text-foreground aria-selected:shadow-key aria-selected:hover:bg-background",
        /**
         * Sidebar / list navigation row (same look as SidebarItem). Mark the current row with data-active="true" or
         * aria-current → subtle fill + 2px primary bar on the left + foreground text.
         */
        nav: cn(
          "w-full justify-start text-left font-normal text-muted-foreground hover:bg-fill hover:text-foreground",
          "data-[active=true]:bg-fill data-[active=true]:font-medium data-[active=true]:text-foreground data-[active=true]:shadow-[inset_2px_0_0_var(--primary)]",
          "aria-[current=page]:bg-fill aria-[current=page]:font-medium aria-[current=page]:text-foreground aria-[current=page]:shadow-[inset_2px_0_0_var(--primary)]",
          "aria-[current=true]:bg-fill aria-[current=true]:font-medium aria-[current=true]:text-foreground aria-[current=true]:shadow-[inset_2px_0_0_var(--primary)]",
          "focus-visible:ring-inset data-[drop-target=true]:bg-primary/20 data-[drop-target=true]:text-foreground data-[drop-target=true]:ring-2 data-[drop-target=true]:ring-inset data-[drop-target=true]:ring-primary/60",
        ),
        /** Select-style trigger (a button that opens a picker or tree): the field surface and outline of Select / Input. Pair with size="field". */
        field: "theme-input-surface justify-between border text-left font-normal text-foreground hover:bg-surface-low hover:text-foreground",
        /** Click-away scrim under a dropped-down panel: dims the content it covers and dismisses the panel when pressed. */
        scrim: "rounded-none bg-background/55 hover:bg-background/55",
        link: "text-secondary-text underline-offset-4 hover:underline",
        /**
         * Glass icon buttons in the floating app header (search, queue, account). Chrome lives in
         * `.theme-shell-icon-button` (index.css): translucent low tone, blur, hairline; open/pressed tint with primary.
         */
        shell:
          "theme-shell-icon-button text-foreground/80 hover:text-foreground aria-expanded:text-foreground",
        /**
         * Controls that sit on top of photos (viewer toolbars, media tiles). Translucent backdrop scrim + blur with a
         * white foreground, so they read on any image in both themes. Pressed = solid primary.
         */
        overlay:
          "bg-backdrop/50 text-white shadow-elevation-1 backdrop-blur-md hover:bg-backdrop/80 hover:text-white aria-expanded:bg-backdrop/80 focus-visible:ring-white/50 data-[pressed=true]:bg-primary data-[pressed=true]:text-primary-foreground data-[pressed=true]:hover:bg-primary data-[pressed=true]:hover:text-primary-foreground",
      },
      size: {
        default: cn("h-9 px-4 py-2 has-[>svg]:px-3", TOUCH_TARGET),
        xs: cn("h-6 gap-1 rounded-sm px-2 text-xs has-[>svg]:px-2 [&_svg:not([class*='size-'])]:size-3", TOUCH_TARGET),
        compact: cn("h-7 gap-2 px-2 text-xs has-[>svg]:px-2 [&_svg:not([class*='size-'])]:size-3.5", TOUCH_TARGET),
        /** Wrapping user-content actions (tags), not a fixed-height toolbar key. */
        content: cn("h-auto min-h-6 gap-1 px-2 py-1 text-xs font-normal whitespace-normal break-words text-left", TOUCH_TARGET),
        /** Field-height trigger whose label may run to two lines (variant="field"). */
        field: cn("h-auto min-h-9 gap-3 px-3 py-2", TOUCH_TARGET),
        "field-icon": "size-10 p-0 justify-center",
        sm: cn("h-8 gap-2 rounded-sm px-3 has-[>svg]:px-3", TOUCH_TARGET),
        lg: "h-10 rounded-sm px-6 has-[>svg]:px-4",
        /** Touch-first worded key in a bottom-docked bar: 44px on phones, `default` (36px) from sm up. */
        touch: cn("h-11 px-5 has-[>svg]:px-3 sm:h-9 sm:px-4", TOUCH_TARGET),
        icon: cn("size-9", TOUCH_TARGET),
        /** Touch-first key in a bottom-docked bar: 44px on phones, `icon` (36px) from sm up. */
        "icon-touch": cn("size-11 sm:size-9", TOUCH_TARGET),
        "icon-xs": cn("size-6 rounded-sm [&_svg:not([class*='size-'])]:size-3", TOUCH_TARGET),
        "icon-sm": cn("size-8 rounded-sm", TOUCH_TARGET),
        "icon-lg": "size-10 rounded-sm",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  }
)

function Button({
  className,
  variant = "default",
  size = "default",
  asChild = false,
  ...props
}: React.ComponentProps<"button"> &
  VariantProps<typeof buttonVariants> & {
    asChild?: boolean
  }) {
  const Comp = asChild ? Slot.Root : "button"

  return (
    <Comp
      data-slot="button"
      data-variant={variant}
      data-size={size}
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  )
}

export { Button, buttonVariants }

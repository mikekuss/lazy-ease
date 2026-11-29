'use client'

import { useCallback, useEffect, useLayoutEffect, useReducer, useRef, type CSSProperties, type ImgHTMLAttributes, type Ref, type SyntheticEvent } from 'react'
import { preload } from 'react-dom'
import {
  candidateSet,
  classicCandidates,
  createLazyEase,
  focusStyles,
  fullLadder,
  isDirect,
  normalizeFocalPoint,
  normalizeLoader,
  parsePlaceholder,
  percentPosition,
  snapQuality,
  snapRatio,
  type AttachOptions,
  type FocalPoint,
  type ImageLoader,
  type ImageLoaderFunction,
  type LoadState,
  type ResolvedLoader,
  type Reveal,
  type ThumbHashDecoder,
} from '@lazy-ease/core'
import { useLazyEaseConfig, type LoadingStrategy } from './context.js'
import { warnOnce } from './dev.js'
import { invalidCombination } from './layout.js'

// The development checks below read `process.env.NODE_ENV` inside a `try`.
// Bundlers replace the expression, so a production build folds the check to
// `if (false)` and drops it, and a development build runs it even without a
// `process` global (Vite). Without a bundler, `process` is missing: that read
// throws before `dev` is set, so the error is swallowed and the checks are
// skipped; an error from the checks themselves is rethrown. They are written
// out where they are used, because esbuild folds neither a helper nor a flag
// assigned inside a `try`.
declare const process: { env: { NODE_ENV?: string } }

/** One art-direction source of a `<picture>`. */
export interface ImageSource {
  /** The media query it applies under, e.g. `'(min-width: 800px)'`. */
  media: string
  src: string
  /** The ratio the backend crops this source to. */
  aspectRatio?: number
  /** Oriented source dimensions. */
  srcWidth?: number
  srcHeight?: number
  /** Kept in view when cropped, in percent of the source. */
  focalPoint?: FocalPoint
  /** Slot of this source. Default: the image's `sizes`, else `100vw`. */
  sizes?: string
  /** Crop token from the backend for this source. */
  token?: string
  version?: string
}

export interface ImageProps
  extends Omit<ImgHTMLAttributes<HTMLImageElement>, 'src' | 'srcSet' | 'sizes' | 'width' | 'height' | 'loading' | 'placeholder'> {
  src: string
  alt: string
  /** Rendered width in CSS px. */
  width?: number
  /** Rendered height in CSS px. Only valid together with `width` (fixed mode). */
  height?: number
  /** Box ratio in ratio mode. In fill mode, the crop ratio sent to the backend. */
  aspectRatio?: number
  /** The box fills its positioned parent. */
  fill?: boolean
  /**
   * Who crops a cropped image. Default: the browser for a fill image without
   * `aspectRatio` whose source dimensions are known, otherwise the server.
   */
  crop?: 'server' | 'browser'
  /** Prepared slot: the candidates are built for it and activated with a fade. */
  sizes?: string
  /** Oriented width of the source. Ladder widths above it are not offered. */
  srcWidth?: number
  /** Oriented height of the source. With `srcWidth`, reserves the intrinsic ratio. */
  srcHeight?: number
  /** Opaque revision passed to the loader. */
  version?: string
  /** Opaque crop token passed to the loader, for a backend that signs crops. */
  token?: string
  /**
   * The point to keep in view when the image is cropped, in percent of the
   * source (0–100), on the server and in the browser. Default: the center.
   */
  focalPoint?: FocalPoint
  /** Snapped to the nearest quality the loader allows. */
  quality?: number
  /** `lazy` and `eager` fade in after activation; `native` puts the real sources in the HTML. */
  loading?: LoadingStrategy
  /** Preload distance for `loading="lazy"`. */
  rootMargin?: string
  /** Native, eager, `fetchpriority="high"`, no fade and a preload. For the LCP image only. */
  priority?: boolean
  /** A CSS color, a data URI, `thumbhash:<base64>` (with the provider's `thumbhash` decoder) or `'none'`. */
  placeholder?: string
  /** Crossfade in ms. 0 swaps directly and needs no box. */
  fadeDuration?: number
  /** Keyframes for the fade instead of the crossfade: `focusReveal` from `@lazy-ease/core`. Default: the provider's. */
  reveal?: Reveal
  /** Loads `src` as is, without the loader. */
  unoptimized?: boolean
  loader?: ImageLoader | ImageLoaderFunction
  /** Art-direction sources, in a `<picture>`. Their ratios belong in CSS, through `--le-ar` on the box. */
  sources?: readonly ImageSource[]
  /** Adds native markup in `<noscript>` for visitors without JavaScript, over the placeholder in a box. Deferred images only. */
  noScript?: boolean
  /** Every state change. `loaded` once per source, also for an image that loaded before hydration. */
  onStateChange?: (state: LoadState, img: HTMLImageElement) => void
  /**
   * A new source keeps the displayed image until its own has loaded and
   * decoded, then crossfades to it, with no placeholder in between. A failed
   * one shows the error state. Native and `priority` images always do.
   */
  keepImage?: boolean
  /** Keeps the box element, and its styles and class. */
  wrapperClassName?: string
  wrapperStyle?: CSSProperties
  /** Forwarded to the `<img>`. */
  ref?: Ref<HTMLImageElement>
}

const INERT = 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs='

interface Sources {
  src: string
  srcSet?: string
  sizes?: string
}

/** The native candidates for a slot: 1× and 2× of a known `width`, else the full ladder. */
function nativeSources(
  loader: ResolvedLoader,
  src: string,
  direct: boolean,
  { srcWidth, srcHeight, crop, focus, sizes, width, quality, version, token }: { srcWidth?: number; srcHeight?: number; crop?: number; focus?: FocalPoint; sizes?: string; width?: number; quality: number; version?: string; token?: string },
): Sources {
  if (direct) return { src }
  const { formats, widths: ladder } = loader
  // Nothing is detected yet, so the server HTML takes WebP.
  const format = formats === 'auto' ? formats : (['webp', 'jpeg'] as const).find((f) => formats.includes(f)) ?? formats[0]!
  const set = candidateSet({
    // A known width caps the slot at 2×, also under `sizes`.
    widths: width === undefined ? fullLadder({ ladder, srcWidth }) : classicCandidates({ width, ladder, srcWidth }),
    srcWidth,
    srcHeight,
    loader,
    src,
    aspectRatio: crop,
    focalPoint: crop ? focus : undefined,
    quality,
    format,
    version,
    token,
  })
  return { src: set.src, srcSet: set.srcset, sizes: set.srcset && (sizes ?? (width ? `${width}px` : '100vw')) }
}

/** Calls `ref` with `node`, as React does, and returns its cleanup. */
function setRef(ref: Ref<HTMLImageElement> | undefined, node: HTMLImageElement | null) {
  if (typeof ref == 'function') return ref(node)
  if (ref) ref.current = node
}

/**
 * An image that loads at the size it is rendered at, behind an inline
 * placeholder, through the lazy-ease controller of `@lazy-ease/core`.
 */
export function Image(props: ImageProps) {
  // A new src is a new logical source: it starts over with its placeholder, unless it keeps the image.
  return <ImageBox key={props.keepImage ? '' : props.src} {...props} />
}

function ImageBox({
  src,
  alt,
  width,
  height,
  aspectRatio,
  fill = false,
  crop,
  sizes,
  srcWidth,
  srcHeight,
  version,
  token,
  focalPoint,
  quality,
  loading,
  rootMargin,
  priority = false,
  placeholder,
  fadeDuration,
  reveal,
  unoptimized = false,
  loader: loaderProp,
  sources = [],
  noScript = false,
  onStateChange,
  keepImage,
  wrapperClassName,
  wrapperStyle,
  className,
  style,
  onLoad,
  decoding = 'async',
  ref,
  ...imgProps
}: ImageProps) {
  const config = useLazyEaseConfig()
  const strategy = loading ?? config.loading
  const native = priority || strategy === 'native'

  let dev = false
  try {
    if (process.env.NODE_ENV !== 'production') {
      dev = true
      const problem = invalidCombination({ fill, width, height, aspectRatio, sizes, priority, loading: strategy, crop, srcWidth, srcHeight })
      if (problem) throw new Error(`[lazy-ease] ${problem} (src: ${src})`)
    }
  } catch (error) {
    if (dev) throw error
  }

  const direct = unoptimized || isDirect(src, config.domains)
  const loader = loaderProp && !direct ? normalizeLoader(loaderProp) : config.loader
  const q = snapQuality(quality ?? config.quality, loader.qualities)
  const fadeMs = fadeDuration ?? config.fadeDuration
  const measured = !native && !direct && sizes === undefined
  const mode = fill ? 'fill' : height !== undefined ? 'fixed' : aspectRatio !== undefined ? 'ratio' : 'intrinsic'
  const declared = mode === 'fixed' ? width! / height! : aspectRatio
  const sourceRatio = srcWidth && srcHeight ? srcWidth / srcHeight : undefined
  // Mirrors the controller: the browser crops a fill image without a declared ratio when it knows the source's.
  const browserCrop = mode !== 'intrinsic' && (crop ? crop === 'browser' : fill && declared === undefined && !!sourceRatio)
  const serverCrop = mode === 'intrinsic' || browserCrop || declared === undefined || direct ? undefined : snapRatio(declared, loader.ratios)
  const focus = mode === 'intrinsic' ? undefined : normalizeFocalPoint(focalPoint)
  const prepared = (slot: string | undefined) =>
    nativeSources(loader, src, direct, { srcWidth, srcHeight, crop: serverCrop, focus, sizes: slot, width, quality: q, version, token })
  const real = measured ? undefined : prepared(sizes)

  // The placeholder; an invalid value falls back to the provider's.
  const decoder = config.thumbhash
  const requested = parsePlaceholder(placeholder ?? config.placeholder, decoder)
  const parsed = requested ?? parsePlaceholder(config.placeholder, decoder) ?? { style: {} }
  // A decoded ThumbHash on the server, or only its color with the image swapped in on activation.
  const ssrImage = parsed.lazy && (config.thumbhashSsr === 'image' || priority)
  // A copy: the parsed styles are shared, memoized per hash. A lazy() that throws leaves the
  // color, as the controller does; its error is reported from a timer, or logged on the server,
  // where a timer's error would end the process.
  let painted: CSSProperties | undefined
  if (ssrImage)
    try {
      painted = parsed.lazy!()
    } catch (error) {
      if (typeof window > 'u') console.error(error)
      else
        setTimeout(() => {
          throw error
        })
    }
  let paint: CSSProperties = { ...(painted ?? parsed.style) }
  if (paint.backgroundImage) paint.backgroundPosition = focus ? percentPosition(focus) : 'center'

  // A measured image is positioned by the controller, its no-JS fallback by these styles.
  const focused = focus && (!measured || noScript) ? focusStyles({ focus, crop: serverCrop, srcWidth, srcHeight }) : undefined
  const fallback = !native && noScript && prepared(sizes)
  // A box only where something needs it: fill, a fade, browser focal positioning, wrapper
  // props or a no-JS fallback. The fallback shares one grid cell with the inert img: it
  // covers it in a reserved slot and, where no height is reserved, takes its own.
  const boxed =
    fill || wrapperClassName !== undefined || wrapperStyle !== undefined || (!native && fadeMs > 0) || !!fallback || (measured ? !!focus : !!focused?.box.containerType)

  const ratio = mode === 'fixed' ? `${width} / ${height}` : mode === 'ratio' ? `${aspectRatio}` : sourceRatio && `${srcWidth} / ${srcHeight}`
  // With breakpoint sources, CSS owns the ratio: `--le-ar` on the box or an ancestor.
  const ar = ratio && (sources.length ? `var(--le-ar, ${ratio})` : ratio)
  const slot: CSSProperties = fill
    ? { position: 'absolute', inset: 0 }
    : { width: width ?? '100%', maxWidth: mode === 'fixed' ? '100%' : undefined, aspectRatio: ar }
  const cover = fill || !!ar

  const pictureSources = sources.map((source) => {
    const sourceCrop = source.aspectRatio && snapRatio(source.aspectRatio, loader.ratios)
    const set = nativeSources(loader, source.src, isDirect(source.src, config.domains), {
      ...source,
      crop: sourceCrop,
      focus: normalizeFocalPoint(source.focalPoint),
      sizes: source.sizes ?? sizes ?? '100vw',
      quality: q,
    })
    return { media: source.media, src: set.src, srcSet: set.srcSet ?? set.src, sizes: set.sizes }
  })

  // The logical source: a new one fires its own first onLoad and shows its placeholder.
  // A measured image's src is its key, and its candidates upgrade in place. Like the
  // controller's, it is the URLs alone: a new `sizes` or `media` keeps the source, and
  // so does a new `version` of a direct source, whose URL it doesn't change.
  const identity = JSON.stringify([measured && [src, version], real?.src, real?.srcSet, pictureSources.map((s) => s.srcSet)])
  const latest = useRef({
    onLoad,
    onStateChange,
    loader,
    decoder,
    reveal,
    event: undefined as SyntheticEvent<HTMLImageElement> | undefined,
    // The currentSrc the stored load event was for.
    eventSrc: '',
    // The last state reported and the source attached for it: a re-attach of the same
    // source repeats none.
    state: '',
    // The identity of the source last displayed, '' before the first display.
    shown: '',
    // The placeholder styles React rendered for that source.
    paint: {} as CSSProperties,
    // The focal styles React rendered, and the source the img has: the one displayed, or the one
    // whose install ended a hold.
    focused,
    installed: '',
    hidden: false,
  })
  const kept = latest.current
  const revealer = reveal ?? config.reveal
  // The controller owns the placeholder from display on and removes it after the fade:
  // a rerender renders the same styles again, so React neither writes it back nor
  // removes it early. A native image keeps its displayed image under a new source, as does `keepImage`.
  // `placeholderStyle` is this source's own, for the layout effect.
  const placeholderStyle = paint
  if (kept.shown && (native || keepImage || kept.shown === identity)) paint = kept.paint
  // So does it keep the focal styles of that image, which the controller paints from, until the new source installs.
  const held = !native && keepImage && kept.shown && kept.shown !== identity && kept.installed !== identity
  const focal = held ? kept.focused : focused
  const [, rerender] = useReducer((n: number) => n + 1, 0)
  // The controller calls the hooks of the committed render, and a render renders the
  // placeholder it committed: a render React discards or holds back changes neither.
  useLayoutEffect(() => {
    Object.assign(kept, { onLoad, onStateChange, loader, decoder, reveal: revealer, paint, focused: focal })
  })
  // Boxed, the img fills the box (one grid cell with a fallback); bare, it is the slot and carries the placeholder.
  const imgStyle: CSSProperties = {
    display: 'block',
    ...(boxed ? { gridArea: fallback ? '1/1' : undefined, width: '100%', height: cover ? '100%' : 'auto' } : { ...slot, height: 'auto' }),
    objectFit: cover ? 'cover' : undefined,
    ...focal?.img,
    ...(boxed ? null : paint),
    ...style,
  }

  const imgWidth = fill ? undefined : (width ?? (mode === 'intrinsic' ? srcWidth : undefined))
  const imgHeight =
    mode === 'fixed'
      ? height
      : imgWidth && (mode === 'ratio' ? Math.round(imgWidth / aspectRatio!) : sourceRatio && Math.round(imgWidth / sourceRatio))

  if (priority) {
    // At most one preload: the first source under its media query, else the img itself,
    // from the same strings as the markup so React dedupes it with its own.
    const first = pictureSources[0] ?? real!
    preload(first.src, {
      as: 'image',
      imageSrcSet: first.srcSet,
      imageSizes: first.sizes,
      media: pictureSources[0]?.media,
      fetchPriority: 'high',
      crossOrigin: imgProps.crossOrigin,
      referrerPolicy: imgProps.referrerPolicy,
    })
  }

  const self = useRef<HTMLImageElement>(null)
  const imgRef = useCallback((node: HTMLImageElement | null) => {
    self.current = node
    return setRef(ref, node)
  }, [ref])

  let options: AttachOptions = { loading: strategy === 'eager' ? 'eager' : undefined, keepImage, rootMargin: rootMargin ?? config.rootMargin, dwellTime: config.dwellTime, fadeDuration: fadeMs, reveal: revealer && ((edge) => kept.reveal?.(edge) ?? [{ opacity: 0, easing: 'ease-out' }, { opacity: 1 }]) }
  if (native) options = { ...options, loading: 'native', priority }
  else if (measured)
    options = { ...options, src, quality: q, width, height, aspectRatio, fill, crop, srcWidth, srcHeight, focalPoint: focus, version, token }
  else options = { ...options, srcset: real!.srcSet, sizes: real!.sizes, url: real!.src }
  // Only a ThumbHash shown as its color goes to the controller, which swaps in the image on activation.
  // One painted here as its image only says whether it is transparent, so that it fades out with the fade.
  options.transparent = parsed.transparent
  if (!native && parsed.lazy && !ssrImage) options.placeholder = requested ? (placeholder ?? config.placeholder) : config.placeholder
  // Equivalent config keeps the attachment: the loader and decoder are compared by
  // what they offer and called through `latest`, so inline ones don't re-attach.
  // For a measured image, a probe URL tells a changed URL scheme from an inline loader
  // with the same output. Prepared images carry their URLs in `options`, native ones in
  // the img's own attributes, so `identity` (new URLs attach again), and a direct source
  // must never reach the loader.
  const { widths, ratios, qualities, formats } = loader
  const probe = measured ? loader.url({ src, width: widths[0]!, quality: qualities[0]!, format: formats === 'auto' ? formats : formats[0]! }) : ''
  // A reveal is a function, so only whether there is one counts: it is called through `latest`,
  // so another one takes effect at the next display without a re-attach.
  // A new box (`boxed`) renders a new img, which needs its own attachment.
  const signature = JSON.stringify([options, pictureSources, config.domains, widths, ratios, qualities, formats, probe, !!decoder, !!options.reveal, boxed, identity])

  // In the commit, like the hooks: the layout cleanup ends the old attachment before the new
  // render's hooks are published, so the old source's load, decode or reveal reaches none
  // of them, and a removed image's events reach no onLoad. Attaching reads no layout.
  useLayoutEffect(() => {
    const img = self.current!
    const state = latest.current
    // Destroying a displayed source removed the placeholder that React wrote for this new one.
    // A native image keeps its displayed image under a new source, with nothing painted under it,
    // and so does `keepImage` while the img still displays an image: the controller paints it.
    // The inert pixel is none: a new img has it, complete at once where it is cached (Chromium).
    // Once a held source installed, the img no longer has the shown one: that one starts over too.
    // The sum compares both with `identity`: an identity is one JSON array, so no other identity or '' adds up to two of it.
    if (native || (keepImage && img.complete && img.naturalWidth && img.currentSrc !== INERT) ? !state.shown : state.shown + state.installed !== identity + identity) {
      // The author's own styles win over the placeholder, as in the markup.
      Object.assign(img.closest<HTMLElement>('[data-le]')!.style, placeholderStyle, boxed ? wrapperStyle : style)
      // A deferred source left before it was displayed starts over, with its placeholder
      // and onLoad, when it comes back.
      if (!native) state.shown = ''
    }
    // The SSR placeholder sets the background position, which the decoded image keeps.
    const thumbhash: ThumbHashDecoder | undefined =
      decoder &&
      ((hash) => {
        const decoded = state.decoder?.(hash)
        const lazy = decoded?.lazy
        return decoded && { ...decoded, lazy: lazy && (() => ({ ...lazy(), backgroundPosition: 'center' })) }
      })
    const attachment = createLazyEase({ thumbhash, domains: config.domains, detectFormat: config.detectFormat }).attach(img, {
      ...options,
      loader: { widths, ratios, qualities, formats, url: (params) => state.loader.url(params) },
      root: config.root,
      onStateChange(next) {
        if (next == 'loading' && held) {
          state.installed = identity
          rerender()
        }
        // Compares the last state and its source with this one's, and keeps this one.
        if (state.state === (state.state = next + identity)) return
        state.onStateChange?.(next, img)
      },
      onDisplay(_, event) {
        // A native image calls onLoad from its React handler. An adopted one counts as shown
        // only at its first display: a new source's own load is still on its way. A shown source
        // installed over a held one that loaded but never displayed is displayed again.
        if (state.shown + state.installed == identity + identity || native) {
          if (!event && !state.shown) state.shown = identity
          return
        }
        // Adoption has no event of its own. A load seen for this very source before a
        // re-attach (one mid-decode) is still its first load; otherwise no onLoad follows.
        const loaded = state.event && (event ? state.event.nativeEvent === event : state.eventSrc === img.currentSrc)
        if (event && !loaded) return
        state.installed = state.shown = identity
        if (!loaded) return
        const synthetic = state.event as unknown as { currentTarget: EventTarget | null }
        // React has reset currentTarget since the event was dispatched.
        synthetic.currentTarget = img
        try {
          state.onLoad?.(state.event!)
        } finally {
          synthetic.currentTarget = null
        }
      },
    })
    // A target hidden for its fade before a re-attach (Strict Mode) is hidden again, so it still fades.
    if (state.hidden && attachment.state === 'loading') img.style.opacity = '0'
    return () => {
      state.hidden = img.style.opacity === '0' && attachment.state === 'loading'
      attachment.destroy()
    }
    // `options` is covered by its signature, which leaves out the root and the format detector.
  }, [signature, config.root, config.detectFormat])

  // Mount-time development checks.
  useEffect(() => {
    let dev = false
    try {
      if (process.env.NODE_ENV !== 'production') {
        dev = true
        if (!requested) warnOnce(`placeholder:${src}`, `Invalid placeholder for ${src}${decoder ? '' : ' (thumbhash: needs the provider’s thumbhash decoder)'}. Using the provider default.`)
        if (mode === 'intrinsic' && !sourceRatio) {
          warnOnce(`intrinsic:${src}`, `${src} has no height to reserve and will shift the layout when it loads. Add \`srcWidth\` and \`srcHeight\`, \`aspectRatio\`, \`height\` or \`fill\`.`)
        }
        if (loaderProp && direct) warnOnce(`loader:${src}`, `${src} loads as is, so its \`loader\` prop is ignored.`)
        const rect = self.current!.getBoundingClientRect()
        if (!native && rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < innerHeight && rect.left < innerWidth && rect.right > 0) {
          warnOnce(`viewport:${src}`, `${src} is in the first viewport but waits for hydration. Set \`loading="native"\` or \`priority\` so its URL is in the server HTML.`)
        }
      }
    } catch (error) {
      if (dev) throw error
    }
    // Checks the props the image mounted with; later changes are not re-checked.
  }, [])

  // A native image has its real sources in the markup, a deferred one the inert pixel.
  const html = native ? real : undefined
  const img = (
    <img
      {...imgProps}
      {...(boxed ? null : { 'data-le': '', 'data-le-auto': 'off' })}
      ref={imgRef}
      alt={alt}
      // React sets attributes in prop order, and WebKit selects a candidate as soon
      // as srcset is set: sizes must already be there.
      sizes={html?.sizes}
      src={html?.src ?? INERT}
      srcSet={html?.srcSet}
      width={imgWidth}
      height={imgHeight}
      loading={native && !priority ? 'lazy' : undefined}
      decoding={decoding}
      fetchPriority={priority ? 'high' : imgProps.fetchPriority}
      className={className}
      onLoad={(event) => {
        const state = latest.current
        state.event = event
        state.eventSrc = event.currentTarget.currentSrc
        // A native image calls onLoad here, with currentTarget set, on the first load of its source.
        if (native && state.shown !== identity && event.currentTarget.currentSrc !== INERT) {
          state.shown = identity
          state.onLoad?.(event)
        }
      }}
      style={imgStyle}
    />
  )
  const content = (
    <>
      {sources.length ? (
        // With a fallback, the picture is the grid item that holds the inert img.
        <picture style={fallback ? { gridArea: '1/1' } : undefined}>
          {pictureSources.map((source) =>
            native ? (
              <source key={source.media} media={source.media} sizes={source.sizes} srcSet={source.srcSet} />
            ) : (
              <source key={source.media} media={source.media} data-le-sizes={source.sizes} data-le-srcset={source.srcSet} />
            ),
          )}
          {img}
        </picture>
      ) : (
        img
      )}
      {fallback && (
        // Without scripting, the noscript element is the grid item that holds the fallback.
        <noscript style={{ gridArea: '1/1' }}>
          <img
            alt={alt}
            sizes={fallback.sizes}
            src={fallback.src}
            srcSet={fallback.srcSet}
            width={imgWidth}
            height={imgHeight}
            loading="lazy"
            decoding="async"
            className={className}
            style={imgStyle}
          />
        </noscript>
      )}
    </>
  )
  if (!boxed) return content
  return (
    <span
      data-le=""
      data-le-auto="off"
      className={wrapperClassName}
      style={{ display: fallback ? 'grid' : 'block', gridTemplateRows: fallback ? '100%' : undefined, position: 'relative', ...slot, ...focal?.box, ...paint, ...wrapperStyle }}
    >
      {content}
    </span>
  )
}

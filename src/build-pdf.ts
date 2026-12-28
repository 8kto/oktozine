#!/bin/env node

import { mkdir } from 'node:fs/promises'

import fontkit, { FontkitFont } from '@pdf-lib/fontkit'
import chalk from 'chalk'
import fs from 'fs-extra'
import { JSDOM } from 'jsdom'
import path from 'path'
import {
  Color,
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFPage,
  PDFRawStream,
  PDFRef,
  rgb,
} from 'pdf-lib'
import puppeteer from 'puppeteer'

import { getConsumingAppVersion } from './lib/config'
import { logger } from './lib/logger'
import { measure } from './lib/measure'
import { getCssPath, getHtmlModuleBuildPath, getPdfBuildPath, getReleasePath, resolveContentPaths } from './lib/paths'
import {
  chunkCachePath,
  hashContent,
  IIncrementalBuildInfo,
  loadRegistry,
  resolveIncrementalPlan,
  saveRegistry,
} from './lib/pdf-chunk-registry'
import { assembleDocumentHtml, getFullPageTemplate, readModuleHtmlPages } from './lib/pdf-html-assembler'
import { buildToc } from './lib/table-of-contents'
import { wrapContentSections } from './lib/wrap-sections'
import type { IDocumentConfig, ITocItem } from './types'

// Number of parallel Chromium instances for PDF rendering.
// Override with PDF_PARALLEL=N environment variable. Read lazily (not cached
// into a module-level constant) so it reflects whatever the env var is set to
// at build time, even when set from within a dynamically-imported build
// config file — those load after this module's top-level code has already run.
const getPdfParallel = (): number => Math.max(1, parseInt(process.env.PDF_PARALLEL ?? '4', 10))

// Each Puppeteer browser instance registers exit/signal handlers on the process.
// With many parallel instances the default limit of 10 triggers a warning.
process.setMaxListeners(0)

const BROWSER_ARGS = [
  '--no-sandbox',
  '--disable-setuid-sandbox',
  '--start-fullscreen',
  '--lang=ru-RU,ru', // FIXME
  '--disable-translate',
  // Prevents Chrome from using /dev/shm (often limited) for shared memory,
  // which causes PDF rendering failures when many instances run in parallel.
  '--disable-dev-shm-usage',
]

// ── Browser helpers ──────────────────────────────────────────────────────────

const launchBrowser = () => puppeteer.launch({ headless: 'new' as const, defaultViewport: null, args: BROWSER_ARGS })

type Browser = Awaited<ReturnType<typeof launchBrowser>>
type GetBrowser = () => Promise<Browser>

/**
 * page.setContent() leaves the page's document URL at about:blank, so relative
 * url()s (in the injected CSS or in the HTML itself) have no base to resolve
 * against. Prefixing a <base href> pointing at the running static file server
 * — the same server webServerPort serves <outputPath>/chunks-html/ from —
 * gives them one.
 */
const getWebServerBaseUrl = (config: IDocumentConfig): string | undefined =>
  config.webServerPort ? `http://localhost:${config.webServerPort}/` : undefined

const setupPage = async (
  browser: Awaited<ReturnType<typeof launchBrowser>>,
  html: string,
  cssPath: string,
  baseHref?: string,
) => {
  const page = await browser.newPage()
  await page.setExtraHTTPHeaders({ 'Accept-Language': 'ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7' })
  page.on('console', (msg) => logger.info(`PAGE LOG: ${msg.text()}`))
  page.on('requestfailed', (r) => logger.error(`Failed request: ${r.url()} — ${r.failure()?.errorText}`))
  await page.setViewport({ width: 1280, height: 720 })
  await page.setContent(baseHref ? `<base href="${baseHref}">${html}` : html, { waitUntil: 'networkidle0' })
  await page.addStyleTag({ path: cssPath })
  await page.evaluateHandle('document.fonts.ready')

  return page
}

/**
 * tsx compiles with keepNames:true, injecting __name() calls into serialized
 * function bodies. Define it in the browser context so page.evaluate() works.
 */
const injectNamePolyfill = (page: Awaited<ReturnType<typeof setupPage>>) =>
  page.evaluate(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(window as any).__name = (target: any, value: string) => {
      Object.defineProperty(target, 'name', { value, configurable: true })

      return target
    }
  })

// ── Chunk rendering ──────────────────────────────────────────────────────────

// getBrowser supplies a (possibly reused) browser — see the worker pool in
// createDocumentContentPdf, which keeps one browser per parallel slot alive
// across chunks instead of paying full Chromium startup cost per chunk.
const renderChunkOnce = async (
  getBrowser: GetBrowser,
  html: string,
  pageRange: string,
  cssPath: string,
  baseHref?: string,
): Promise<Buffer> => {
  const browser = await getBrowser()
  const page = await setupPage(browser, html, cssPath, baseHref)

  try {
    await page.emulateMediaType('print')

    // No displayHeaderFooter — we add headers/footers via pdf-lib after merge
    // so that page numbers are correct across the full merged document.
    return await page.pdf({
      printBackground: true,
      preferCSSPageSize: true,
      displayHeaderFooter: false,
      margin: { top: 0, right: 0, bottom: 0, left: 0 },
      scale: 1,
      pageRanges: pageRange,
      timeout: 60_000,
    })
  } finally {
    await page.close()
  }
}

// Retry once on failure — parallel Chrome instances can fail transiently
// due to resource contention (shared memory, CPU spikes, etc.). getBrowser()
// transparently relaunches if the browser died between attempts.
const renderChunk = async (
  getBrowser: GetBrowser,
  html: string,
  pageRange: string,
  cssPath: string,
  baseHref?: string,
): Promise<Buffer | null> => {
  try {
    logger.debug(chalk.gray(`Rendering PDF chunk ${pageRange}`))

    return await renderChunkOnce(getBrowser, html, pageRange, cssPath, baseHref)
  } catch (err) {
    if ((err as Error)?.message.includes('Page range exceeds page count')) {
      return null
    }

    logger.debug(chalk.gray(`chunk ${pageRange}: retrying after error — ${(err as Error).message}`))

    return renderChunkOnce(getBrowser, html, pageRange, cssPath, baseHref)
  }
}

// One-off render outside the worker pool (e.g. the TOC-patch pass) — launches
// and closes its own browser since there's no pool slot to reuse.
const renderSingleChunk = async (
  html: string,
  pageRange: string,
  cssPath: string,
  baseHref?: string,
): Promise<Buffer | null> => {
  const browser = await launchBrowser()

  try {
    return await renderChunk(async () => browser, html, pageRange, cssPath, baseHref)
  } finally {
    await browser.close()
  }
}

const writeFullContentToFile = (id: string, html: string, htmlChunksPath: string): void => {
  const fileName = `$fullHtmlContent-${id}.html`
  fs.writeFile(path.join(htmlChunksPath, fileName), html)
  logger.info(chalk.bgBlueBright(`HTML dumped into "${fileName}" file`))
}

// ── PDF DOM preparation ──────────────────────────────────────────────────────

const buildTocForPage = async (
  page: Awaited<ReturnType<typeof setupPage>>,
  config: IDocumentConfig,
  htmlChunksPath: string,
): Promise<void> => {
  const { tocConfig, outputPath } = config

  if (!tocConfig) {
    return
  }

  try {
    const { documents = {}, ...tocDefaults } = config.tocOverrides ?? {}
    const mergedTocOverrides = { ...tocDefaults, ...documents[config.id] }
    const toc = await page.evaluate(buildToc, { ...config.tocConfig, tocOverrides: mergedTocOverrides })
    const rootId = tocConfig.rootId ?? 'toc-main'
    const tocHtml = await page.evaluate((id: string) => document.getElementById(id)?.innerHTML || '', rootId)

    // FIXME
    const lang = process.env.OB_LANG
    if (lang) {
      await page.evaluate((language: string) => document.body.classList.add(`lang-${language}`), lang)
    }

    fs.writeFile(path.join(htmlChunksPath, `$toc-${config.id}.html`), tocHtml)
    fs.writeFile(path.join(outputPath, `$toc-${config.id}.json`), JSON.stringify(toc, null, 2))
  } catch (err) {
    logger.error(err, 'build-pdf: cannot create TOC')
  }
}

/**
 * Estimates the total page count for chunk planning.
 *
 * page-delimiter separates HTML chapters, not PDF pages — one chapter
 * typically spans multiple PDF pages. When buildPartSize/buildProcessesNum
 * are configured the user knows the real page count; the delimiter count is
 * only used as a fallback estimate when those props are absent.
 */
const estimatePageCount = (page: Awaited<ReturnType<typeof setupPage>>, config: IDocumentConfig): Promise<number> => {
  if (config.buildPartSize && config.buildProcessesNum) {
    return Promise.resolve(config.buildPartSize * config.buildProcessesNum)
  }

  return page.evaluate(() => document.querySelectorAll('.page-delimiter').length + 1)
}

interface IPreparedPdf {
  finalHtml: string
  approxPageCount: number
}

/**
 * Phase 1: launch one browser, mutate the DOM (TOC, section-wrap), estimate
 * page count, and serialise the resulting HTML for chunk rendering.
 * Returns null on error (already logged).
 */
const preparePdfHtml = async (
  html: string,
  config: IDocumentConfig,
  htmlChunksPath: string,
): Promise<IPreparedPdf | null> => {
  const browser = await launchBrowser()

  try {
    const page = await setupPage(browser, html, getCssPath(config), getWebServerBaseUrl(config))
    await injectNamePolyfill(page)
    await buildTocForPage(page, config, htmlChunksPath)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await page.evaluate(wrapContentSections as any, { selector: '.content', wrapperClass: 'room-section' })

    const approxPageCount = await estimatePageCount(page, config)
    const finalHtml = await page.content()

    if (process.env.BUILD_DUMP_HTML !== 'false') {
      writeFullContentToFile(config.id, finalHtml, htmlChunksPath)
    }

    return { finalHtml, approxPageCount }
  } catch (err) {
    logger.error(err)

    return null
  } finally {
    await browser.close()
  }
}

interface IChunkPlan {
  N: number
  chunkSize: number
}

/**
 * Resolves chunk count (N) and pages-per-chunk (chunkSize).
 * Uses config values when available; falls back to dividing approxPageCount
 * evenly across up to PDF_PARALLEL workers.
 */
export const resolveChunkPlan = (config: IDocumentConfig, approxPageCount: number): IChunkPlan => {
  const N = config.buildProcessesNum ?? Math.min(getPdfParallel(), approxPageCount)
  const chunkSize = config.buildPartSize ?? Math.ceil(approxPageCount / N)

  return { N, chunkSize }
}

// ── PDF /Dests helpers ───────────────────────────────────────────────────────

/**
 * After merging pages from multiple chunk PDFs into mergedPdf, rebuild the
 * /Catalog/Dests flat dictionary so that all hyperlinks point to the correct pages.
 *
 * Chrome stores named destinations in /Catalog/Dests (a flat PDFName→dest dict),
 * not in the /Names/Dests name-tree. Link annotations use /Dest /name-key.
 * Each chunk rendered the same full HTML with different pageRanges, so each
 * chunk's /Dests only contains entries for pages in that chunk's rendered range.
 * We collect one entry per anchor (from whichever chunk covers its target page)
 * and remap the page ref to the merged document.
 */
const rebuildNamedDestinations = (
  mergedPdf: PDFDocument,
  chunks: Array<{ doc: PDFDocument; pageOffset: number }>,
  anchorPageOut?: Map<string, number>,
): void => {
  const mergedPages = mergedPdf.getPages()
  const allEntries: Array<[PDFName, ReturnType<typeof mergedPdf.context.obj>]> = []

  for (const { doc, pageOffset } of chunks) {
    const srcPages = doc.getPages()
    const pageObjNumToLocal = new Map(srcPages.map((p, i) => [p.ref.objectNumber, i]))
    const pageObjNums = new Set(pageObjNumToLocal.keys())

    const catalog = doc.catalog
    // Chrome uses /Catalog/Dests (flat dict with PDFName keys), not /Names/Dests tree
    const destsEntry = catalog.get(PDFName.of('Dests'))
    if (!destsEntry) {
      logger.debug(chalk.yellow(`chunk @${pageOffset}: catalog has no /Dests`))
      continue
    }
    const destsDict = destsEntry instanceof PDFRef ? doc.context.lookup(destsEntry) : destsEntry
    if (!(destsDict instanceof PDFDict)) {
      continue
    }

    let chunkCount = 0
    for (const key of destsDict.keys()) {
      const destVal = destsDict.get(key)
      const dest = destVal instanceof PDFRef ? doc.context.lookup(destVal) : destVal
      if (!(dest instanceof PDFArray)) {
        continue
      }
      const pageRef = dest.get(0)
      if (!(pageRef instanceof PDFRef) || !pageObjNums.has(pageRef.objectNumber)) {
        continue
      }

      const localIdx = pageObjNumToLocal.get(pageRef.objectNumber)
      if (localIdx === undefined) {
        continue
      }
      const mergedPage = mergedPages[pageOffset + localIdx]
      if (!mergedPage) {
        continue
      }

      const newDest = mergedPdf.context.obj([
        mergedPage.ref,
        ...Array.from({ length: dest.size() - 1 }, (_, i) => dest.get(i + 1)),
      ])
      allEntries.push([key, newDest])
      chunkCount++

      if (anchorPageOut) {
        anchorPageOut.set(key.toString().slice(1), pageOffset + localIdx + 1)
      }
    }
    logger.debug(chalk.gray(`chunk @${pageOffset}: ${srcPages.length} pages, ${chunkCount} dests`))
  }

  logger.debug(chalk.gray(`total named destinations collected: ${allEntries.length}`))
  if (allEntries.length === 0) {
    return
  }

  // Rebuild /Catalog/Dests as a flat dict (Chrome's format)
  const newDestsDict = mergedPdf.context.obj({})
  for (const [key, dest] of allEntries) {
    newDestsDict.set(key, dest)
  }
  mergedPdf.catalog.set(PDFName.of('Dests'), newDestsDict)

  logger.debug(chalk.gray(`rebuilt ${allEntries.length} named destinations in /Catalog/Dests`))
}

// ── TOC helpers ──────────────────────────────────────────────────────────────

/** Recursively collects all anchor IDs from TOC items. */
const flattenTocIds = (items: ITocItem[]): string[] =>
  items.flatMap((item) =>
    [item.id, ...(item.items ? flattenTocIds(item.items) : [])].filter((id): id is string => !!id),
  )

// ── Cross-chunk anchor correction ───────────────────────────────────────────

/**
 * Chrome emits named destinations for every link target when rendering each
 * chunk, even for elements whose actual page is outside that chunk's rendered
 * range. Those out-of-range elements get mapped to an incorrect page within
 * the chunk (often matching a nearby in-range element). Since only the chunk
 * that contains the TOC links (chunk-0) emits destinations for section headers
 * in later chunks, those headers end up with wrong page numbers.
 *
 * Detection: in document order (DFS over TOC), page numbers must be
 * monotonically non-decreasing. An item whose page is less than the running
 * maximum from all previously-visited items is a cross-chunk victim.
 * Correction: replace with the first child's page (h2 and first entry are
 * typically on the same page), falling back to the running maximum.
 *
 * Returns the set of anchor IDs that were corrected.
 */
const correctCrossChunkAnchors = (tocItems: ITocItem[], anchorPageOut: Map<string, number>): Set<string> => {
  const corrected = new Set<string>()

  const traverse = (items: ITocItem[], minPage: number): number => {
    let prevPage = minPage

    for (const item of items) {
      if (item.$skipped) {
        continue
      }

      const page = item.id ? anchorPageOut.get(item.id) : undefined

      // Recurse into children first so their pages are corrected before we
      // use them as the fallback for this item.
      let childMaxPage = prevPage
      if (item.items?.length) {
        childMaxPage = traverse(item.items, prevPage)
      }

      if (item.id && page !== undefined) {
        if (page < prevPage) {
          const firstChildId = item.items?.find((c) => c.id && !c.$skipped)?.id
          const firstChildPage = firstChildId ? anchorPageOut.get(firstChildId) : undefined
          const fixed = firstChildPage ?? prevPage
          anchorPageOut.set(item.id, fixed)
          corrected.add(item.id)
          prevPage = Math.max(prevPage, fixed)
        } else {
          prevPage = page
        }
      }

      prevPage = Math.max(prevPage, childMaxPage)
    }

    return prevPage
  }

  traverse(tocItems, 0)

  return corrected
}

// ── PDF outlines (bookmarks) ─────────────────────────────────────────────────

/**
 * Injects a PDF /Outlines tree into `pdf` using the TOC hierarchy and the
 * anchor→page map produced by rebuildNamedDestinations.
 *
 * Items without an `id` or whose id is not in `anchorPageOut` are silently
 * skipped. The outline is fully expanded by default (positive /Count at every
 * level so PDF readers show all items immediately).
 */
const addPdfOutlines = (pdf: PDFDocument, tocItems: ITocItem[], anchorPageOut: Map<string, number>): void => {
  const { context } = pdf
  const pages = pdf.getPages()

  type OutlineNode = { ref: PDFRef; dict: PDFDict; descendantCount: number }

  const buildLevel = (items: ITocItem[], parentRef: PDFRef): OutlineNode[] => {
    const nodes: OutlineNode[] = []

    for (const item of items) {
      if (item.$skipped) {
        continue
      }
      const pageNum = item.id ? anchorPageOut.get(item.id) : undefined
      if (pageNum === undefined) {
        continue
      }
      const page = pages[pageNum - 1]
      if (!page) {
        continue
      }

      const dict = context.obj({}) as PDFDict
      const ref = context.register(dict)

      dict.set(PDFName.of('Title'), PDFHexString.fromText(item.label))
      dict.set(PDFName.of('Dest'), context.obj([page.ref, PDFName.of('XYZ'), null, null, null]))
      dict.set(PDFName.of('Parent'), parentRef)

      let descendantCount = 0
      if (item.items && item.items.length > 0) {
        const children = buildLevel(item.items, ref)
        if (children.length > 0) {
          linkSiblings(children)
          dict.set(PDFName.of('First'), children[0].ref)
          dict.set(PDFName.of('Last'), children[children.length - 1].ref)
          descendantCount = children.reduce((n, c) => n + 1 + c.descendantCount, 0)
          // Positive = subtree open/expanded by default
          dict.set(PDFName.of('Count'), context.obj(descendantCount))
        }
      }

      nodes.push({ ref, dict, descendantCount })
    }

    return nodes
  }

  const linkSiblings = (nodes: OutlineNode[]): void => {
    for (let i = 0; i < nodes.length; i++) {
      if (i > 0) {
        nodes[i].dict.set(PDFName.of('Prev'), nodes[i - 1].ref)
        nodes[i - 1].dict.set(PDFName.of('Next'), nodes[i].ref)
      }
    }
  }

  const rootDict = context.obj({}) as PDFDict
  const rootRef = context.register(rootDict)
  rootDict.set(PDFName.of('Type'), PDFName.of('Outlines'))

  const topNodes = buildLevel(tocItems, rootRef)
  if (topNodes.length === 0) {
    return
  }

  linkSiblings(topNodes)
  rootDict.set(PDFName.of('First'), topNodes[0].ref)
  rootDict.set(PDFName.of('Last'), topNodes[topNodes.length - 1].ref)
  const totalCount = topNodes.reduce((n, c) => n + 1 + c.descendantCount, 0)
  rootDict.set(PDFName.of('Count'), context.obj(totalCount))

  pdf.catalog.set(PDFName.of('Outlines'), rootRef)
  logger.debug(chalk.gray(`Added PDF outline: ${totalCount} bookmark entries`))
}

// ── PDF page decoration ──────────────────────────────────────────────────────

const rgb255 = (r: number, g: number, b: number) => rgb(r / 255, g / 255, b / 255)

interface IDecorateOptions {
  skipHeaderAndFooter?: number[]
  skipHeader?: number[]
  skipFooter?: number[]
}

// Header/footer text is drawn as vector outlines (glyph paths) rather than with
// PDFPage.drawText, so it isn't embedded as a PDF text object and can't be
// selected/copied by readers — only the visible shape is written to the page.

/**
 * pdf-lib's drawSvgPath() flips the Y axis to match SVG's convention (Y grows
 * downward), but fontkit glyph paths are already in PDF-style, Y-up font units.
 * Negating every Y coordinate here cancels that flip out so glyphs render
 * right-side up.
 *
 * fontkit glyph paths only ever emit M/L/Q/C/Z commands (see @pdf-lib/fontkit's
 * Path.toSVG); each of them pairs its args as (x, y) coordinates, so negating
 * every odd-indexed arg flips just the Y half of each pair.
 */
export const flipSvgPathY = (svgPath: string): string =>
  svgPath.replace(/([MLQCZ])([^MLQCZ]*)/g, (_match, cmd: string, argsStr: string) => {
    if (!argsStr) {
      return cmd
    }
    const args = argsStr.trim().split(' ').map(Number)
    for (let i = 1; i < args.length; i += 2) {
      args[i] = -args[i]
    }

    return cmd + args.join(' ')
  })

export const widthOfOutlineTextAtSize = (font: FontkitFont, text: string, size: number): number => {
  const { positions } = font.layout(text)
  const totalAdvance = positions.reduce((sum, p) => sum + p.xAdvance, 0)

  return (totalAdvance * size) / font.unitsPerEm
}

/** Draws `text` as filled vector shapes (glyph outlines) instead of a selectable text object. */
const drawTextOutline = (
  page: PDFPage,
  text: string,
  font: FontkitFont,
  opts: { x: number; y: number; size: number; color: Color },
): void => {
  const { glyphs, positions } = font.layout(text)
  const scale = opts.size / font.unitsPerEm
  let penX = opts.x

  glyphs.forEach((glyph, i) => {
    const { xAdvance, xOffset, yOffset } = positions[i]
    const svgPath = glyph.path.toSVG()
    if (svgPath) {
      page.drawSvgPath(flipSvgPathY(svgPath), {
        x: penX + xOffset * scale,
        y: opts.y + yOffset * scale,
        scale,
        color: opts.color,
      })
    }
    penX += xAdvance * scale
  })
}

/**
 * Draws a centered page number footer and a centered title header on each page.
 * All skip arrays use 1-based page numbers; negative values count from the end
 * (-1 = last page, -2 = second-to-last, etc.).
 */
const decoratePdfPages = (
  mergedPdf: PDFDocument,
  headerText: string,
  font: FontkitFont,
  opts: IDecorateOptions = {},
): void => {
  const grayColor = rgb255(137, 137, 137)
  const fontSize = 6 // 8px CSS ≈ 6pt in PDF (8 × 72/96)

  const totalPages = mergedPdf.getPageCount()
  const resolve = (pages: number[] = []) => new Set(pages.map((n) => (n < 0 ? totalPages + n + 1 : n)))

  const skipBoth = resolve(opts.skipHeaderAndFooter)
  const skipHdr = resolve(opts.skipHeader)
  const skipFtr = resolve(opts.skipFooter)

  mergedPdf.getPages().forEach((page, i) => {
    const pageNum = i + 1 // 1-based
    const { width, height } = page.getSize()
    const pageNumStr = String(pageNum)

    if (!skipBoth.has(pageNum) && !skipHdr.has(pageNum)) {
      const hdrWidth = widthOfOutlineTextAtSize(font, headerText, fontSize)
      drawTextOutline(page, headerText, font, {
        x: (width - hdrWidth) / 2,
        y: height - 14,
        size: fontSize,
        color: grayColor,
      })
    }

    if (!skipBoth.has(pageNum) && !skipFtr.has(pageNum)) {
      const numWidth = widthOfOutlineTextAtSize(font, pageNumStr, fontSize)
      drawTextOutline(page, pageNumStr, font, { x: (width - numWidth) / 2, y: 8, size: fontSize, color: grayColor })
    }
  })
}

/** Draws header/footer on a specific range of pages (1-based, inclusive). */
const decoratePagesInRange = (
  pdf: PDFDocument,
  headerText: string,
  font: FontkitFont,
  fromPage: number,
  toPage: number,
  opts: IDecorateOptions = {},
): void => {
  const grayColor = rgb255(137, 137, 137)
  const fontSize = 6
  const totalPages = pdf.getPageCount()
  const resolve = (pages: number[] = []) => new Set(pages.map((n) => (n < 0 ? totalPages + n + 1 : n)))
  const skipBoth = resolve(opts.skipHeaderAndFooter)
  const skipHdr = resolve(opts.skipHeader)
  const skipFtr = resolve(opts.skipFooter)

  for (let pageNum = fromPage; pageNum <= toPage; pageNum++) {
    const page = pdf.getPage(pageNum - 1)
    const { width, height } = page.getSize()

    if (!skipBoth.has(pageNum) && !skipHdr.has(pageNum)) {
      const hdrWidth = widthOfOutlineTextAtSize(font, headerText, fontSize)
      drawTextOutline(page, headerText, font, {
        x: (width - hdrWidth) / 2,
        y: height - 14,
        size: fontSize,
        color: grayColor,
      })
    }
    if (!skipBoth.has(pageNum) && !skipFtr.has(pageNum)) {
      const numStr = String(pageNum)
      const numWidth = widthOfOutlineTextAtSize(font, numStr, fontSize)
      drawTextOutline(page, numStr, font, { x: (width - numWidth) / 2, y: 8, size: fontSize, color: grayColor })
    }
  }
}

export const isBlankPage = (doc: PDFDocument, page: ReturnType<typeof doc.getPage>): boolean => {
  const resolve = (ref: unknown): unknown => (ref instanceof PDFRef ? doc.context.lookup(ref) : ref)

  const contents = page.node.get(PDFName.of('Contents'))
  if (!contents) {
    return true
  }

  const resolved = resolve(contents)

  if (resolved instanceof PDFArray) {
    if (resolved.size() === 0) {
      return true
    }
    for (let i = 0; i < resolved.size(); i++) {
      const stream = resolve(resolved.get(i))
      if (stream instanceof PDFRawStream && stream.contents.length > 20) {
        return false
      }
    }

    return true
  }

  if (resolved instanceof PDFRawStream) {
    return resolved.contents.length <= 20
  }

  return false
}

/**
 * Chrome can also insert one or more blank pages — sized like the content
 * that precedes them, not like what follows — immediately before a page
 * that switches to a different named `@page` size (e.g. the bestiary's
 * landscape content pages giving way to the back cover's portrait
 * `fullpage_image` page). Unlike the trailing-blank-page case, these survive
 * a simple "is the last page blank" check, because the page right after
 * them renders real content, not blank.
 *
 * Must run *after* rebuildNamedDestinations: it can remove pages from the
 * middle of the document, which would invalidate the pageOffset + localIdx
 * arithmetic that function relies on. Removing pages here is safe because
 * the artifacts are, by construction, blank — nothing has a named
 * destination pointing at them.
 *
 * `PDFDocument.removePage()` doesn't invalidate pdf-lib's internal page
 * cache — only `addPage`/`insertPage` do — so `doc.getPage()`/`getPages()`
 * can return a stale, longer-than-reality array as soon as *anything* has
 * called `removePage()` on this document before (e.g. the trailing-blank
 * trim right above this function's call site). `doc.getPageCount()` stays
 * accurate though (it's a plain counter), so slicing the stale array down
 * to that count recovers the true current page list. From there we keep
 * our own snapshot in sync by hand instead of re-querying the document
 * mid-loop, since our own removals would go stale the same way.
 */
export const trimPageSizeTransitionArtifacts = (doc: PDFDocument): number => {
  let trimmed = 0
  const pages = doc.getPages().slice(0, doc.getPageCount())
  let anchorIdx = pages.length - 1

  while (anchorIdx > 0) {
    const anchorPage = pages[anchorIdx]
    const candidateIdx = anchorIdx - 1
    const candidatePage = pages[candidateIdx]

    if (!isBlankPage(doc, candidatePage)) {
      break
    }

    const anchorSize = anchorPage.getSize()
    const candidateSize = candidatePage.getSize()
    if (anchorSize.width === candidateSize.width && anchorSize.height === candidateSize.height) {
      // Same size as the page it precedes — not a size-transition artifact,
      // leave it alone rather than guess.
      break
    }

    logger.debug(chalk.gray(`Trimmed blank page-size-transition artifact before page ${anchorIdx + 1}`))
    doc.removePage(candidateIdx)
    pages.splice(candidateIdx, 1)
    trimmed++
    anchorIdx--
  }

  return trimmed
}

const mergeChunks = async (
  chunkBuffers: Buffer[],
  headerText: string,
  fontPath: string,
  decorateOpts?: IDecorateOptions,
  anchorPageOut?: Map<string, number>,
): Promise<Uint8Array> => {
  const mergedPdf = await PDFDocument.create()
  const philosopherBytes = await fs.readFile(fontPath)
  const font = fontkit.create(philosopherBytes)

  const chunkMeta: Array<{ doc: PDFDocument; pageOffset: number; pageCount: number }> = []
  let pageOffset = 0

  for (const buf of chunkBuffers) {
    const doc = await PDFDocument.load(buf)
    const srcIndices = doc.getPageIndices()
    if (srcIndices.length === 0) {
      continue
    } // empty chunk (over-estimated page count)

    const copied = await mergedPdf.copyPages(doc, srcIndices)
    copied.forEach((p) => mergedPdf.addPage(p))

    chunkMeta.push({ doc, pageOffset, pageCount: srcIndices.length })
    pageOffset += srcIndices.length
  }

  const endBlankPageDetection = measure('Detect blank page artifacts')
  // Chrome generates a trailing blank page when the last element uses a named CSS page
  // (e.g. `page: fullpage_image` on the back cover). Strip any such blank tail pages
  // before rebuilding named destinations, so page indices remain accurate.
  while (mergedPdf.getPageCount() > 0 && isBlankPage(mergedPdf, mergedPdf.getPage(mergedPdf.getPageCount() - 1))) {
    logger.debug(chalk.gray(`Trimmed trailing blank page; pages remaining: ${mergedPdf.getPageCount() - 1}`))
    mergedPdf.removePage(mergedPdf.getPageCount() - 1)
  }
  logger.info(chalk.gray(endBlankPageDetection()))

  const endRebuildNamedDestinations = measure('Rebuild PDF links')
  rebuildNamedDestinations(mergedPdf, chunkMeta, anchorPageOut)
  logger.info(chalk.gray(endRebuildNamedDestinations()))

  const trimmedArtifacts = trimPageSizeTransitionArtifacts(mergedPdf)
  if (trimmedArtifacts > 0) {
    logger.info(chalk.gray(`Trimmed ${trimmedArtifacts} blank page-size-transition artifact(s)`))
  }

  decoratePdfPages(mergedPdf, headerText, font, decorateOpts)

  return mergedPdf.save()
}

// ── Chunk range planning ─────────────────────────────────────────────────────

/**
 * Builds an array of Puppeteer page-range strings (e.g. ["1-50", "51-100", "101-999999"])
 * for splitting the full PDF into N parallel chunks of chunkSize pages each.
 * The last chunk is always open-ended so it captures any over-estimated pages.
 */
export const buildChunkRanges = (N: number, chunkSize: number): string[] =>
  Array.from({ length: N }, (_, i) => {
    const start = i * chunkSize + 1
    const end = i === N - 1 ? 999999 : (i + 1) * chunkSize

    return `${start}-${end}`
  })

// ── Main PDF builder ─────────────────────────────────────────────────────────

const applyOutlines = async (
  bytes: Uint8Array,
  config: IDocumentConfig,
  anchorPageOut: Map<string, number>,
): Promise<Uint8Array> => {
  const tocJsonPath = path.join(config.outputPath, `$toc-${config.id}.json`)
  try {
    const tocItems: ITocItem[] = JSON.parse(await fs.readFile(tocJsonPath, 'utf8'))
    const doc = await PDFDocument.load(bytes)

    const corrected = correctCrossChunkAnchors(tocItems, anchorPageOut)

    if (corrected.size > 0) {
      logger.debug(chalk.gray(`Corrected ${corrected.size} cross-chunk anchor(s): ${[...corrected].join(', ')}`))

      // Patch /Catalog/Dests in the merged PDF so rendered TOC links also navigate
      // to the right page (not just the bookmarks panel).
      const destsEntry = doc.catalog.get(PDFName.of('Dests'))
      const destsDict = destsEntry instanceof PDFRef ? doc.context.lookup(destsEntry) : destsEntry
      if (destsDict instanceof PDFDict) {
        const pages = doc.getPages()
        for (const anchorId of corrected) {
          const pageNum = anchorPageOut.get(anchorId)
          if (pageNum === undefined) {
            continue
          }
          const page = pages[pageNum - 1]
          if (!page) {
            continue
          }
          destsDict.set(PDFName.of(anchorId), doc.context.obj([page.ref, PDFName.of('XYZ'), null, null, null]))
        }
      }
    }

    addPdfOutlines(doc, tocItems, anchorPageOut)

    return doc.save()
  } catch (err) {
    logger.warn(err, 'Could not add PDF outlines; saving without bookmarks')

    return bytes
  }
}

const createDocumentContentPdf = async (
  html: string,
  outputFilenamePath: string,
  config: IDocumentConfig,
  pdfCachePath: string,
  htmlChunksPath: string,
  incremental?: IIncrementalBuildInfo,
): Promise<void> => {
  const { pageNumbersFontPath } = resolveContentPaths(config)
  // ── Phase 1: DOM setup (TOC, section-wrap, page count, HTML serialisation) ─
  const endSetup = measure('Setup PDF doc: TOC, sections wrap...')
  const prepared = await preparePdfHtml(html, config, htmlChunksPath)
  if (!prepared) {
    return
  }

  const { finalHtml, approxPageCount } = prepared
  const { outputPath } = config
  const { N, chunkSize } = resolveChunkPlan(config, approxPageCount)
  logger.info(chalk.gray(`${endSetup()}, ~${approxPageCount} pages`))

  const rebuildAll = { cached: new Map<number, Buffer>(), toRebuild: new Set(Array.from({ length: N }, (_, i) => i)) }
  const incrPlan =
    incremental && config.shouldUsePdfCache
      ? await resolveIncrementalPlan(
          pdfCachePath,
          config.id,
          incremental.fileOrder,
          incremental.fileHashes,
          N,
          chunkSize,
        )
      : rebuildAll

  // ── Phase 2: parallel chunk rendering ─────────────────────────────────────
  const ranges = buildChunkRanges(N, chunkSize)
  const toRenderRanges = ranges.filter((_, i) => incrPlan.toRebuild.has(i))
  logger.info(
    chalk.gray(
      `rendering ${incrPlan.toRebuild.size}/${N} (by ${chunkSize}) chunks: ${toRenderRanges.join(', ') || 'none (all cached)'}`,
    ),
  )
  const endRender = measure('PDF render')

  let chunkResults: Array<{ i: number; buf: Buffer | null }>
  try {
    // Worker-pool: at most PDF_PARALLEL chunks render at a time.
    // Starting all N chunks simultaneously saturates the HTTP server when N is large.
    // Each worker keeps one browser alive across all the chunks it handles instead
    // of relaunching Chromium per chunk — launch is the dominant per-chunk cost,
    // and a shared browser also reuses its HTTP cache for the CSS/fonts/images
    // fetched from the local dev server on every render.
    const cssPath = getCssPath(config)
    const ordered: Array<{ i: number; buf: Buffer | null }> = new Array(ranges.length)
    let next = 0
    const worker = async (): Promise<void> => {
      let browser: Browser | null = null
      const getBrowser: GetBrowser = async () => {
        if (!browser || !browser.connected) {
          browser = await launchBrowser()
        }

        return browser
      }

      try {
        while (next < ranges.length) {
          const i = next++
          if (incrPlan.cached.has(i)) {
            ordered[i] = { i, buf: incrPlan.cached.get(i)! }
          } else {
            ordered[i] = {
              i,
              buf: await renderChunk(getBrowser, finalHtml, ranges[i], cssPath, getWebServerBaseUrl(config)),
            }
          }
        }
      } finally {
        if (browser) {
          await (browser as Browser).close()
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(getPdfParallel(), ranges.length) }, worker))
    chunkResults = ordered
  } catch (err) {
    logger.error(err)

    return
  }

  logger.info(chalk.gray(endRender()))

  // Persist newly rendered chunks and update the registry for future incremental builds.
  await Promise.all([
    ...chunkResults
      .filter(({ i, buf }) => buf !== null && incrPlan.toRebuild.has(i))
      .map(({ i, buf }) => fs.writeFile(chunkCachePath(pdfCachePath, config.id, i), buf!)),
    incremental
      ? saveRegistry(pdfCachePath, {
          documentId: config.id,
          builtAt: Date.now(),
          N,
          chunkSize,
          fileHashes: incremental.fileHashes,
        })
      : Promise.resolve(),
  ])

  const chunkBuffers = chunkResults.map(({ buf }) => buf).filter((b): b is Buffer => b !== null)

  const decorateOpts: IDecorateOptions = {
    skipHeaderAndFooter: config.skipHeaderAndFooter,
    skipHeader: config.skipHeader,
    skipFooter: config.skipFooter,
  }

  // ── Phase 3: merge + link repair + headers/footers ─────────────────────────
  const endMerge = measure('Merge PDF chunks')
  const anchorPageOut = config.tocConfig ? new Map<string, number>() : undefined
  try {
    const mergedBytes = await mergeChunks(
      chunkBuffers,
      config.header ?? '',
      pageNumbersFontPath,
      decorateOpts,
      anchorPageOut,
    )

    // ── Phase 4: splice TOC pages with page numbers ─────────────────────────
    // Pass 1 already produced the final decorated PDF. Here we:
    //   1. Determine which pages are TOC pages
    //   2. Re-render only those pages with page numbers injected (jsdom + 1 small render)
    //   3. Splice the new pages into the merged PDF in place
    //   4. Decorate only the spliced pages (header/footer)
    if (process.env.BUILD_TOC_PAGENUMS && config.tocConfig && anchorPageOut && anchorPageOut.size > 0) {
      const tocRootId = config.tocConfig.rootId ?? 'toc-main'
      // Primary: look up the named destination Chrome emitted for the TOC root element.
      // Fallback: skipFirstPages tells us how many pre-TOC pages there are.
      const tocStartPage = anchorPageOut.get(tocRootId) ?? (config.bookmarksConfig?.skipFirstPages ?? 0) + 1

      let tocEndPage: number | undefined
      try {
        const tocJsonPath = path.join(outputPath, `$toc-${config.id}.json`)
        const tocItems: ITocItem[] = JSON.parse(await fs.readFile(tocJsonPath, 'utf8'))
        const pages = flattenTocIds(tocItems)
          .map((id) => anchorPageOut!.get(id))
          .filter((p): p is number => p !== undefined)
        if (pages.length > 0) {
          tocEndPage = Math.min(...pages) - 1
        }
      } catch {
        logger.debug('Could not load TOC JSON to determine TOC page range')
      }

      if (tocEndPage !== undefined && tocEndPage >= tocStartPage) {
        logger.info(chalk.gray(`Patching TOC pages ${tocStartPage}–${tocEndPage} with page numbers...`))

        // 1. Inject page numbers into the TOC links (in-process, no browser)
        const dom = new JSDOM(finalHtml)
        const tocRoot = dom.window.document.getElementById(tocRootId)
        if (tocRoot) {
          for (const a of tocRoot.querySelectorAll<HTMLAnchorElement>('a[href^="#"]')) {
            const anchorId = a.getAttribute('href')!.slice(1)
            if (anchorId === tocRootId) {
              continue
            } // skip the self-link sentinel
            const pageNum = anchorPageOut!.get(anchorId)
            if (pageNum !== undefined) {
              const span = dom.window.document.createElement('span')
              span.className = 'toc-page-num'
              span.textContent = String(pageNum)
              // Insert after .toc-dots but before any child <ul>, so flex-wrap
              // puts it on the same row as the label — not after the children.
              const dotsSpan = a.nextElementSibling
              a.parentElement!.insertBefore(span, dotsSpan?.nextElementSibling ?? null)
            }
          }
        }
        const patchedHtml = dom.serialize()

        // 2. Render only the TOC pages
        const tocBuffer = await renderSingleChunk(
          patchedHtml,
          `${tocStartPage}-${tocEndPage}`,
          getCssPath(config),
          getWebServerBaseUrl(config),
        )
        if (tocBuffer) {
          // 3. Splice new TOC pages into the merged PDF
          const mergedDoc = await PDFDocument.load(mergedBytes)
          const tocDoc = await PDFDocument.load(tocBuffer)

          // Remove old TOC pages in reverse order to keep indices stable
          for (let i = tocEndPage - 1; i >= tocStartPage - 1; i--) {
            mergedDoc.removePage(i)
          }

          // Insert the new TOC pages at the same position
          const tocPageCount = tocEndPage - tocStartPage + 1
          const newPages = await mergedDoc.copyPages(tocDoc, [...Array(tocPageCount).keys()])
          newPages.forEach((page, i) => mergedDoc.insertPage(tocStartPage - 1 + i, page))

          // 4. Decorate only the spliced pages (merged PDF is already decorated elsewhere)
          const patchFont = fontkit.create(await fs.readFile(pageNumbersFontPath))
          decoratePagesInRange(mergedDoc, config.header ?? '', patchFont, tocStartPage, tocEndPage, decorateOpts)

          let phase4Bytes = await mergedDoc.save()
          if (config.shouldAddPdfBookmarks && anchorPageOut && anchorPageOut.size > 0) {
            const endPdfBookmarks = measure('Adding bookmarks to PDF')
            phase4Bytes = await applyOutlines(phase4Bytes, config, anchorPageOut)
            logger.info(chalk.gray(endPdfBookmarks()))
          }
          await fs.writeFile(outputFilenamePath, phase4Bytes)
          logger.info(chalk.gray(endMerge()))

          return
        }
      }
    }

    let outBytes
    if (config.shouldAddPdfBookmarks && anchorPageOut && anchorPageOut.size > 0) {
      const endPdfBookmarks = measure('Adding bookmarks to PDF')
      outBytes = await applyOutlines(mergedBytes, config, anchorPageOut)
      logger.info(chalk.gray(endPdfBookmarks()))
    } else {
      outBytes = mergedBytes
    }

    await fs.writeFile(outputFilenamePath, outBytes)
  } catch (err) {
    logger.error(err)

    return
  }

  logger.info(chalk.gray(endMerge()))
}

// ── Public entry point ───────────────────────────────────────────────────────

export const buildPdf = async (config: IDocumentConfig): Promise<void> => {
  logger.info(chalk.green(`Building PDF for "${config.documentTitle}" (${config.documentFileName})...`))

  const { pageNumbersFontPath } = resolveContentPaths(config)
  const pdfCachePath = getPdfBuildPath(config)
  const releasePath = getReleasePath(config)
  const htmlChunksPath = getHtmlModuleBuildPath(config)
  const cssPath = getCssPath(config)

  const outputFilename = config.documentFileName!.replace('{{version}}', getConsumingAppVersion(config))
  const outputFilenamePath = path.join(releasePath, outputFilename)
  const coverHtmlFile = config.coverHtmlFile ? `${config.coverHtmlFile}.html` : null
  const backCoverHtmlFile = config.backCoverHtmlFile ? `${config.backCoverHtmlFile}.html` : null

  try {
    await Promise.all([mkdir(pdfCachePath, { recursive: true }), mkdir(releasePath, { recursive: true })])

    const modulePath = htmlChunksPath
    const [coverContent, backCoverContent, cssContent] = await Promise.all([
      coverHtmlFile ? fs.readFile(path.join(modulePath, coverHtmlFile), 'utf8') : Promise.resolve(null),
      backCoverHtmlFile ? fs.readFile(path.join(modulePath, backCoverHtmlFile), 'utf8') : Promise.resolve(null),
      fs.readFile(cssPath, 'utf8').catch(() => ''),
    ])

    const sortedPages = await readModuleHtmlPages(modulePath, [coverHtmlFile, backCoverHtmlFile])

    // Compute content hashes for incremental build tracking.
    // Files are already in memory so this adds no I/O.
    const htmlFileOrder = [
      ...(coverHtmlFile ? [coverHtmlFile] : []),
      ...sortedPages.map(([name]) => name),
      ...(backCoverHtmlFile ? [backCoverHtmlFile] : []),
    ]
    const fileHashes: Record<string, string> = { __css__: hashContent(cssContent) }
    if (coverHtmlFile && coverContent) {
      fileHashes[coverHtmlFile] = hashContent(coverContent)
    }
    sortedPages.forEach(([name, content]) => {
      fileHashes[name] = hashContent(content)
    })
    if (backCoverHtmlFile && backCoverContent) {
      fileHashes[backCoverHtmlFile] = hashContent(backCoverContent)
    }

    // Fast path: when N and chunkSize are determinable without running the browser
    // and all chunks are cached with no file changes, skip Puppeteer entirely.
    // Disabled when BUILD_TOC_PAGENUMS is set — it needs anchorPageOut from the full pipeline.
    // anchorPageOut for bookmarks is populated by mergeChunks from cached PDFs without a browser.
    if (!process.env.BUILD_TOC_PAGENUMS && config.shouldUsePdfCache) {
      const registry = await loadRegistry(pdfCachePath, config.id)
      const fastN = config.buildProcessesNum ?? registry?.N
      const fastChunkSize = config.buildPartSize ?? registry?.chunkSize
      if (fastN && fastChunkSize) {
        const plan = await resolveIncrementalPlan(
          pdfCachePath,
          config.id,
          htmlFileOrder,
          fileHashes,
          fastN,
          fastChunkSize,
        )
        if (plan.toRebuild.size === 0) {
          logger.info(chalk.gray(`All HTML unchanged — reusing ${fastN} cached chunks, skipping render`))
          const decorateOpts: IDecorateOptions = {
            skipHeaderAndFooter: config.skipHeaderAndFooter,
            skipHeader: config.skipHeader,
            skipFooter: config.skipFooter,
          }
          const cachedBuffers = Array.from({ length: fastN }, (_, i) => plan.cached.get(i)).filter(
            (b): b is Buffer => b !== undefined,
          )
          const anchorPageOut = config.shouldAddPdfBookmarks && config.tocConfig ? new Map<string, number>() : undefined
          const mergedBytes = await mergeChunks(
            cachedBuffers,
            config.header ?? '',
            pageNumbersFontPath,
            decorateOpts,
            anchorPageOut,
          )

          let outBytes: Uint8Array
          if (config.shouldAddPdfBookmarks && anchorPageOut && anchorPageOut.size > 0) {
            const endPdfBookmarks = measure('Adding bookmarks to PDF')
            outBytes = await applyOutlines(mergedBytes, config, anchorPageOut)
            logger.info(chalk.gray(endPdfBookmarks()))
          } else {
            outBytes = mergedBytes
          }

          await fs.writeFile(outputFilenamePath, outBytes)
          logger.info(chalk.green(`>> Generated PDF document for ${outputFilenamePath}`))

          return
        }
      }
    }

    const fullHtmlContent = assembleDocumentHtml(config, coverContent, sortedPages, backCoverContent)

    await createDocumentContentPdf(
      getFullPageTemplate(fullHtmlContent),
      outputFilenamePath,
      config,
      pdfCachePath,
      htmlChunksPath,
      {
        fileOrder: htmlFileOrder,
        fileHashes,
      },
    )

    logger.info(chalk.green(`>> Generated PDF document for ${outputFilenamePath}`))
  } catch (error) {
    const err = error as Error
    logger.error(err.stack)
    logger.error(chalk.red('>> Error during build:'))
    logger.error(err)
  }
}

// Module declarations for packages without bundled TypeScript types.

declare module 'hypher' {
  interface HypherLanguage {
    patterns: string[]
    leftmin?: number
    rightmin?: number
    [key: string]: unknown
  }
  export default class Hypher {
    constructor(language: HypherLanguage)
    hyphenate(word: string): string[]
  }
}

declare module 'hyphenation.ru' {
  const patterns: { patterns: string[]; leftmin?: number; rightmin?: number; [key: string]: unknown }
  export default patterns
}

declare module 'markdown-it-ins' {
  import type { PluginSimple } from 'markdown-it'
  const plugin: PluginSimple
  export default plugin
}

declare module 'hyphenopoly' {
  interface HyphenopolyConfig {
    require: string[]
    defaultLanguage?: string
    hyphen?: string
    loader?: (file: string) => Promise<Buffer>
    exceptions?: Record<string, string>
  }
  export function config(options: HyphenopolyConfig): Promise<(text: string) => string>
}

declare module '@pdf-lib/fontkit' {
  export interface FontkitPath {
    toSVG(): string
  }

  export interface FontkitGlyph {
    id: number
    path: FontkitPath
  }

  export interface FontkitGlyphPosition {
    xAdvance: number
    yAdvance: number
    xOffset: number
    yOffset: number
  }

  export interface FontkitGlyphRun {
    glyphs: FontkitGlyph[]
    positions: FontkitGlyphPosition[]
  }

  export interface FontkitFont {
    unitsPerEm: number
    layout(text: string): FontkitGlyphRun
  }

  export interface Fontkit {
    create(buffer: Uint8Array, postscriptName?: string): FontkitFont
  }

  const fontkit: Fontkit
  export default fontkit
}

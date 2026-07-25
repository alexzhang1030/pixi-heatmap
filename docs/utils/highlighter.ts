import { transformerTwoslash } from '@shikijs/twoslash'
import { createHighlighter, type Highlighter } from 'shiki'
import ts from 'typescript'

// Server-only module (dynamically imported from CodeBlock behind
// import.meta.server): twoslash needs the TypeScript compiler API and
// node_modules type resolution, so it can never ship to the client bundle.

const twoslashTransformer = transformerTwoslash({
  explicitTrigger: true,
  twoslashOptions: {
    compilerOptions: {
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      // no `lib`: short names ('dom') don't resolve in twoslash's vfs, and
      // omitting it lets TS imply esnext + dom from the target anyway
    },
  },
})

let highlighterPromise: Promise<Highlighter> | undefined

function getHighlighter(): Promise<Highlighter> {
  highlighterPromise ??= createHighlighter({
    themes: ['github-light', 'github-dark'],
    langs: ['ts', 'bash'],
  })
  return highlighterPromise
}

export async function highlightCode(code: string, lang = 'ts', twoslash = false): Promise<string> {
  const highlighter = await getHighlighter()
  return highlighter.codeToHtml(code, {
    lang,
    themes: { light: 'github-light', dark: 'github-dark' },
    meta: twoslash ? { __raw: 'twoslash' } : undefined,
    transformers: twoslash ? [twoslashTransformer] : [],
  })
}

import { relative, sep } from "node:path"
import {
  DiagnosticCategory,
  flattenDiagnosticMessage,
  sortAndDeduplicateDiagnostics,
  type Diagnostic as TypeScriptDiagnostic,
  type Program,
} from "typescript/async"
import type { SourceSpan } from "./facts.js"

export interface Diagnostic {
  readonly code: string
  readonly severity: "error" | "warning" | "suggestion" | "message"
  readonly message: string
  readonly span?: SourceSpan
  readonly related?: readonly Diagnostic[]
}

function diagnostic(root: string, item: TypeScriptDiagnostic): Diagnostic {
  const result: Diagnostic = {
    code: `${item.source || "TS"}${item.code}`,
    severity: severity(item.category),
    message: flattenDiagnosticMessage(item, "\n"),
  }
  const related = item.relatedInformation?.map(info => diagnostic(root, info))
  if (!item.fileName || item.pos < 0) return related ? { ...result, related } : result
  const file = relative(root, item.fileName).split(sep).join("/")
  const span = { file, start: item.pos, end: item.end }
  return related ? { ...result, span, related } : { ...result, span }
}

function severity(category: DiagnosticCategory): Diagnostic["severity"] {
  switch (category) {
    case DiagnosticCategory.Error: return "error"
    case DiagnosticCategory.Warning: return "warning"
    case DiagnosticCategory.Suggestion: return "suggestion"
    case DiagnosticCategory.Message: return "message"
  }
}

export async function readDiagnostics(root: string, program: Program): Promise<Diagnostic[]> {
  const groups = await Promise.all([
    program.getConfigFileParsingDiagnostics(),
    program.getProgramDiagnostics(),
    program.getGlobalDiagnostics(),
    program.getSyntacticDiagnostics(),
    program.getBindDiagnostics(),
    program.getSemanticDiagnostics(),
  ])
  return sortAndDeduplicateDiagnostics(groups.flat()).map(item => diagnostic(root, item))
}

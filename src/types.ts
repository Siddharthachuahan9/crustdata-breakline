export type Severity = "P0" | "P1" | "P2" | "SKIP";
export type FindingCategory = "security_cve" | "api_breaking" | "model_deprecation" | "stale_doc";

export interface SendEmailBinding {
  send(message: unknown): Promise<void>;
}

export interface Env {
  BREAKLINE_KV: KVNamespace;
  AI: Ai;
  ASSETS: Fetcher;
  SEND_EMAIL?: SendEmailBinding;
  GITHUB_TOKEN?: string;
  CRUSTDATA_API_KEY?: string;
  RESEND_API_KEY?: string;
  ALERT_FROM_EMAIL?: string;
  ALERT_TO_EMAIL?: string;
}

export interface RepoFile {
  path: string;
  sha: string;
  content: string;
  kind: "manifest" | "code" | "doc";
}

export interface DetectedDependency {
  name: string;
  version: string;
  rawSpec: string;
  ecosystem: "npm" | "PyPI" | "crates.io" | "Go";
  manifestFile: string;
  line: number;
  usedInFiles: Array<{ file: string; line: number; snippet: string }>;
}

export interface DetectedApiUsage {
  vendor: string;
  category: string;
  endpoints: string[];
  officialUrl: string;
  matches: CodeMatch[];
}

export interface DetectedModelUsage {
  provider: "OpenAI" | "Anthropic" | "Google" | "Meta/Groq" | "Other";
  modelId: string;
  matches: CodeMatch[];
}

export interface DetectedSecret {
  kind: string;
  file: string;
  line: number;
  redactedSnippet: string;
  envVarSuggestion: string;
}

export interface CodeMatch {
  file: string;
  line: number;
  snippet: string;
  context: string;
}

export interface ModelReplacement {
  currentModel: string;
  status: "deprecated" | "shutdown_soon" | "legacy_expensive" | "active";
  shutdownDate: string | null;
  dropInModel: string;
  cheaperModel: string;
  estimatedCostSavingsPct: number;
  rationale: string;
}

export interface FixPlan {
  safeForAutoPr: boolean;
  actionType: "remove_unused_dep" | "upgrade_dep" | "swap_model" | "replace_secret" | "update_doc" | "manual_refactor";
  skipPrReason?: string;
  targetFile?: string;
  originalLine?: string;
  replacementLine?: string;
  diffPreview: string;
}

export interface Finding {
  id: string;
  category: FindingCategory;
  severity: Severity;
  title: string;
  vendor: string;
  reason: string;
  officialUrl: string;
  deadline: string | null;
  codeMatches: CodeMatch[];
  staleDocMatches: CodeMatch[];
  modelReplacement?: ModelReplacement;
  cveDetails?: {
    id: string;
    packageName: string;
    ecosystem: string;
    currentVersion: string;
    fixedVersion: string | null;
    usedInRepo: boolean;
    isMajorBump: boolean;
  };
  fixPlan: FixPlan;
  actions: {
    prUrl?: string;
    prNumber?: number;
    emailSentAt?: string;
    aiImpactAudit?: {
      verdict: "SAFE_AUTO_PR" | "PR_WITH_WARNINGS" | "BLOCK_AUTO_PR";
      checkedFiles: string[];
      affectedOtherFiles: string[];
      summary: string;
      modelUsed: string;
    };
  };
}

export interface BreaklineManifest {
  repo: string;
  branch: string;
  lastScannedSha: string;
  lastScannedAt: string;
  apis: Array<{
    vendor: string;
    category: string;
    endpoints: string;
    files: string;
    officialUrl: string;
    status: string;
    lastChecked: string;
  }>;
  models: Array<{
    provider: string;
    modelId: string;
    files: string;
    status: string;
    shutdownDate: string;
    replacement: string;
    savings: string;
  }>;
  vulns: Array<{
    pkg: string;
    ecosystem: string;
    currentVersion: string;
    used: string;
    advisory: string;
    fixedVersion: string;
    action: string;
  }>;
}

export interface RepoScheduleConfig {
  repo: string;
  intervalHours: number; // 0 = off, 1 = hourly, 6 = 6h, 24 = daily, 168 = weekly
  autoPrOnCron?: boolean;
  lastRunAt?: string;
}

export interface ScanReport {
  scanId: string;
  repo: string;
  branch: string;
  headSha: string;
  scanMode: "bootstrap_full" | "incremental_manifest";
  hasBreaklineMd: boolean;
  breaklineMdPreview: string;
  breaklineMdPrUrl?: string;
  aiModelUsed: string;
  crawlSources: Array<{ vendor: string; method: string; url: string }>;
  scheduleHours: number;
  autoPrOnCron: boolean;
  autoEmailLogs: Array<{
    category: "security_cve" | "api_breaking" | "model_deprecation";
    label: string;
    count: number;
    to: string;
    delivered: boolean;
    mode: string;
    subject: string;
    error?: string;
  }>;
  scannedAt: string;
  durationMs: number;
  steps: string[];
  summary: {
    dependenciesDetected: number;
    apisDetected: number;
    modelsDetected: number;
    totalChangesEvaluated: number;
    noiseSkipped: number;
    noiseSkippedPct: number;
    p0Count: number;
    p1Count: number;
    p2Count: number;
    cveCount: number;
    estimatedModelSavingsPct: number;
    prsCreated: number;
    emailsSent: number;
  };
  detectedStack: Array<{
    name: string;
    kind: "api" | "package" | "ai_model";
    version?: string;
    status: "healthy" | "warning" | "critical";
    officialUrl?: string;
  }>;
  findings: Finding[];
}

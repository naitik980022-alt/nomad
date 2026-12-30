// Nomad — hand-written TypeScript definitions for the public API.
// Nomad stays zero-dependency; these declarations ship with the package
// and are not generated. DOM node types are intentionally loose (`any`
// containers) because Nomad's DOM is a documented subset, not a full
// platform implementation — see docs/audit.md (M6).

export interface Cookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  secure?: boolean;
  httpOnly?: boolean;
}

export interface FetchURLOptions {
  userAgent?: string;
  timeoutMs?: number;
  jar?: CookieJar | null;
  blockTrackers?: boolean;
  allowPrivateHosts?: boolean;
  allowFileAccess?: boolean;
  maxResponseBytes?: number;
  extraHeaders?: Record<string, string> | null;
  maxRedirects?: number;
  signal?: AbortSignal;
}

export interface FetchResult {
  status: number;
  url: string;
  headers: Headers;
  body: string;
  ms: number;
  blocked: boolean;
  redirects: number;
}

export interface Link {
  text: string;
  href: string;
}

export interface Asset {
  type: string;
  src?: string;
  href?: string;
  alt?: string;
  rel?: string;
}

export interface Timing {
  fetchMs: number;
  parseMs: number;
  scriptsMs: number;
  totalMs: number;
  blocked?: boolean;
  status?: number;
  redirects?: number;
}

export interface HeadingOutline {
  level: number;
  text: string;
}

export interface Provenance {
  url: string;
  finalUrl: string;
  status: number;
  fetchedAt: string | null;
  redirects: number;
}

export interface PageMetadata {
  title: string | null;
  description: string | null;
  canonical: string | null;
  language: string | null;
  publishedDate: string | null;
  modifiedDate: string | null;
  author: string | null;
  headings: HeadingOutline[];
  wordCount: number;
  provenance: Provenance;
}

export interface BrowserOptions {
  userAgent?: string;
  js?: boolean;
  externalScripts?: boolean;
  blockTrackers?: boolean;
  timeoutMs?: number;
  /** Permit loopback/private targets (local dev only). Default false. */
  allowPrivateHosts?: boolean;
  /** Permit explicit file:// reads. Default false. */
  allowFileAccess?: boolean;
  maxResponseBytes?: number;
  /**
   * Page-script isolation. 'process' (default for library/CLI) runs scripts
   * in a restricted child process. 'vm' is the legacy in-process mode —
   * required for CDP remote-object identity; not a security boundary.
   */
  scriptIsolation?: 'process' | 'vm';
  scriptSettleMs?: number;
  maxPages?: number;
  maxConcurrentNavigations?: number;
}

export interface GotoOptions {
  waitUntil?: string;
}

export interface WaitOptions {
  timeoutMs?: number;
}

export class BlockedUrlError extends Error {
  readonly code: string;
  readonly url: string;
  constructor(message: string, url?: string);
}

export class CookieJar {
  constructor();
  set(name: string, value: string, domain?: string, path?: string, opts?: { secure?: boolean; httpOnly?: boolean }): void;
  delete(name: string): void;
  clear(): void;
  readonly size: number;
  all(): Cookie[];
  headerFor(url: string): string;
  setFromHeaders(headers: Headers, url: string): void;
}

export class Page {
  goto(url: string, options?: GotoOptions): Promise<Page>;
  url(): string;
  title(): string;
  content(): string;
  text(): string;
  markdown(): string;
  links(): Link[];
  assets(): Asset[];
  metadata(): PageMetadata;
  status(): number;
  timing(): Timing;
  scriptErrors(): Array<{ src: string; message: string }>;
  $(selector: string): any;
  $$(selector: string): any[];
  $eval<T>(selector: string, fn: (el: any) => T): T;
  $$eval<T>(selector: string, fn: (els: any[]) => T): T;
  evaluate<T = any>(expression: string | (() => T)): Promise<T>;
  click(selector: string): Promise<boolean>;
  fill(selector: string, text: string): Promise<boolean>;
  type(selector: string, text: string): Promise<boolean>;
  waitForSelector(selector: string, options?: WaitOptions): Promise<any>;
  waitForFunction(fn: string | (() => unknown), options?: WaitOptions): Promise<boolean>;
  wait(ms: number): Promise<void>;
  screenshot(): never;
  cookies(): Cookie[];
  close(): Promise<void>;
}

export class Browser {
  constructor(options?: BrowserOptions);
  static launch(options?: BrowserOptions): Promise<Browser>;
  newPage(): Promise<Page>;
  newContext(): Promise<Browser>;
  contexts(): Browser[];
  pages(): Page[];
  fetch(url: string): Promise<Page>;
  cookies(): Cookie[];
  setCookie(name: string, value: string, domain?: string): Promise<void>;
  clearCookies(): Promise<void>;
  deleteCookie(name: string): Promise<void>;
  close(): Promise<void>;
  readonly closed: boolean;
  readonly userAgent: string;
}

export function fetchURL(url: string, options?: FetchURLOptions): Promise<FetchResult>;
export function isTracker(url: string): boolean;
export function assertSafeUrl(url: string, options?: { allowPrivateHosts?: boolean }): URL;
export function isPrivateHostname(hostname: string): boolean;
export function isPrivateIPv4(host: string): boolean;
export function isPrivateIPv6(host: string): boolean;

export function parseHTML(html: string): any;
export function extractText(root: any): string;
export function querySelectorAllFrom(root: any, selector: string): any[];
export function htmlToMarkdown(doc: any, baseUrl?: string): string;
export function htmlToText(doc: any): string;
export function extractLinks(doc: any, baseUrl?: string): Link[];
export function extractMetadata(doc: any, baseUrl?: string): Omit<PageMetadata, 'provenance'>;

export interface CdpListenInfo {
  port: number;
  host: string;
  url: string;
  bootMs: number;
}

export interface CdpServer {
  server: import('node:http').Server;
  browser: Browser;
  readonly page: Page | null;
  handleCdp(msg: any, ctx?: { events: any[] }): Promise<any>;
  listen(port?: number, host?: string): Promise<CdpListenInfo>;
  close(): Promise<void>;
}

export function createCdpServer(options?: {
  port?: number;
  host?: string;
  browserOptions?: BrowserOptions;
}): CdpServer;

export interface McpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpHandler {
  handle(msg: any): Promise<any>;
  callTool(name: string, args?: Record<string, unknown>): Promise<any>;
  browser: Browser;
  getPage(): Page | null;
  close(): Promise<void>;
}

export function createMcpHandler(browserOptions?: BrowserOptions): McpHandler;
export function startMcpStdio(browserOptions?: BrowserOptions): McpHandler['handle'];
export function startMcpHttp(options?: {
  port?: number;
  host?: string;
  browserOptions?: BrowserOptions;
}): Promise<{ server: import('node:http').Server; port: number; host: string; url: string }>;

export const MCP_TOOLS: McpTool[];
export const NOMAD_VERSION: string;
export const DEFAULT_USER_AGENT: string;
export const DEFAULT_MAX_RESPONSE_BYTES: number;

// --- Research upgrade APIs (0.4.0) ---

export type FetchLike = (url: string, options?: Record<string, unknown>) => Promise<{ status: number; url: string; headers: Headers; body: string; ms: number; blocked?: boolean; redirects?: number }>;

export interface SearchResult { title: string; url: string; snippet: string; }
export interface SearchWebOptions { maxResults?: number; timeoutMs?: number; fetchImpl?: FetchLike | null; }
export interface SearchWebResult { query: string; url: string; results: SearchResult[]; total: number; ms: number; }

export interface CrawlOptions { maxPages?: number; maxDepth?: number; timeoutMs?: number; blockTrackers?: boolean; maxResponseBytes?: number; allowPrivateHosts?: boolean; followPagination?: boolean; fetchImpl?: FetchLike | null; }
export interface CrawlPage { url: string; status: number; text: string; links: string[]; assets: Asset[]; }
export interface CrawlResult { startUrl: string; pages: CrawlPage[]; visited: string[]; }

export interface ReadDocumentOptions { allowFileAccess?: boolean; timeoutMs?: number; fetchImpl?: FetchLike | null; }
export interface ReadDocumentResult { format: 'html' | 'pdf' | 'file'; source: string; text: string; }

export interface EvidenceRow { source: string | null; passage: string; }
export interface AcademicItem { title: string; url: string | null; doi: string | null; authors: string[]; year: string | null; }
export interface AcademicOptions { timeoutMs?: number; fetchImpl?: FetchLike | null; }
export interface AcademicResult { query: string; url: string; results: AcademicItem[]; total: number; ms: number; }

export interface ReportData {
  query: string;
  search: SearchWebResult | null;
  evidence: EvidenceRow[];
  academic: AcademicResult | null;
  methodology: { steps: string[]; limits: Record<string, number | string> };
  limitations: string[];
}
export interface ResearchReport {
  query: string | null;
  sources: string[];
  evidence: EvidenceRow[];
  academic: AcademicItem[];
  methodology: { steps: string[]; limits: Record<string, number | string> };
  limitations: string[];
}
export interface ResearchOptions { maxSources?: number; maxDepth?: number; maxPages?: number; timeoutMs?: number; fetchImpl?: FetchLike | null; }
export interface ResearchResult {
  query: string;
  search: SearchWebResult;
  pages: CrawlPage[];
  evidence: EvidenceRow[];
  academic: AcademicResult | null;
  report: ResearchReport;
}

export function parseDDGResults(html: string): SearchResult[];
export function searchWeb(query: string, options?: SearchWebOptions): Promise<SearchWebResult>;
export function crawl(startUrl: string, options?: CrawlOptions): Promise<CrawlResult>;
export function extractPdfText(content: string): string;
export function readDocument(source: string, options?: ReadDocumentOptions): Promise<ReadDocumentResult>;
export function buildEvidence(pages: Array<{ url?: string; text?: string }>): EvidenceRow[];
export function extractCrossrefItems(json: unknown): AcademicItem[];
export function searchAcademic(query: string, options?: AcademicOptions): Promise<AcademicResult>;
export function verifyClaim(claim: string, evidence: EvidenceRow[]): { supported: boolean; checked: Array<string | null> };
export function generateReport(data: ReportData): ResearchReport;
export function research(query: string, options?: ResearchOptions): Promise<ResearchResult>;

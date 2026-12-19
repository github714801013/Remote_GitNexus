/**
 * Cross-repo call trace.
 *
 * Stitches per-repo directed-path segments (CALLS + HAS_METHOD, via the
 * existing single-repo `trace`) across a single `ContractLink` boundary in the
 * group bridge, and — when a `--pdg` layer is present and the caller opts in —
 * enriches the boundary-adjacent segments with their intra-procedural
 * REACHING_DEF data-flow.
 *
 * Design notes:
 *  - Crossings are bridge hops joined on `symbolUid` (the symbol node id is the
 *    same value the bridge stores as `Contract.symbolUid`). Multi-hop follows
 *    directed consumer→provider ContractLinks up to `crossDepth` boundaries
 *    (default 3, max 10), with a visited-edge set to terminate cycles.
 *  - All trace-specific bridge Cypher lives in THIS module (mirroring the
 *    "all bridge Cypher for this feature lives here" convention in
 *    cross-impact.ts). The trace needs BOTH endpoints of a crossing to stitch a
 *    path, so it issues its own pair query rather than the lossy uid-filtered
 *    neighbor join exported by cross-impact (`resolveBridgeNeighbors`), which
 *    intentionally returns only the far side.
 *  - PDG is enrichment only: data flow never crosses the repo boundary. Full
 *    cross-program (SDG-like) data flow is deferred — see
 *    docs/plans/2026-06-18-002-feat-unified-pdg-impact-evaluation-plan.md.
 */

import { resolveGroupConfig } from './auto-group.js';
import { GroupNotFoundError } from './config-parser.js';
import { getGroupDir } from './storage.js';
import { bridgeProvenanceUnknown, clampCrossDepth, crossRepoCompleteness } from './cross-impact.js';
import type { CrossRepoCompleteness } from './completeness.js';
import { truncationFields } from './completeness.js';
import { compareCodeUnits } from '../../lib/utils.js';
import { closeBridgeDb } from './bridge-db.js';
import {
  openGroupAssociation,
  queryAssociationCrossingsFrom,
  type GroupAssociationSource,
} from './association-source.js';
import { repoInSubgroup } from './group-path-utils.js';
import type {
  GroupPdgFlowHop,
  GroupRepoHandle,
  GroupSymbolResolution,
  GroupToolPort,
} from './service.js';
import type {
  BridgeMeta,
  GroupConfig,
  GroupImpactTruncationReason,
} from './types.js';

// ── Result types (discriminated on `status`) ─────────────────────────────

export interface TraceHop {
  name: string;
  filePath: string;
  startLine: number;
  /** The member repo path (group.yaml key) this hop belongs to. */
  repo: string;
}

export interface TraceEdge {
  relType: string;
  confidence: number;
}

export interface SegmentDataFlow {
  /** Member repo path of the enriched segment. */
  repo: string;
  /** The boundary-adjacent symbol the flow was anchored on. */
  anchor: string;
  variable?: string;
  hops: GroupPdgFlowHop[];
  truncated?: boolean;
}

export interface BridgeCrossing {
  fromRepo: string;
  toRepo: string;
  contractId: string;
  contractType: string;
  matchType: string;
  confidence: number;
  serviceName?: string;
}

export interface GroupTraceEndpoint {
  name: string;
  filePath: string;
  startLine: number;
  repo: string;
}

/**
 * The incompleteness vocabulary, verbatim from `GroupImpactResult` (KTD10).
 *
 * A cross-repo trace and a cross-repo impact can both be cut short by the same
 * two kinds of cause — a runtime limit inside this walk, or a bridge that never
 * held part of the group — and an agent must not have to learn a second
 * vocabulary (or parse a `notes` string) to tell "no path exists" from "we
 * could not have seen the path". Every field here means exactly what it means
 * on `GroupImpactResult`; `notes` stays a human-readable ADDITION to them,
 * never the machine-readable channel.
 */
export interface GroupTraceCompleteness {
  /** True when this answer is a floor rather than a verdict. */
  truncated?: boolean;
  /** Why, when `truncated` — runtime limit ('partial'/'timeout') before structure. */
  truncationReason?: GroupImpactTruncationReason;
  /** Set with `truncated`: the answer under-reports, it never over-reports. */
  riskEpistemic?: 'lower-bound';
  /** In-scope repos absent from the bridge; omitted when none were measured. */
  truncatedRepos?: string[];
}

export interface GroupTraceOkResult extends GroupTraceCompleteness {
  status: 'ok';
  group: string;
  from: GroupTraceEndpoint;
  to: GroupTraceEndpoint;
  /** 0 for a same-repo trace, 1 for a single boundary crossing. */
  crossings: BridgeCrossing[];
  hopCount: number;
  hops: TraceHop[];
  edges: TraceEdge[];
  /** Present only when PDG enrichment ran for at least one segment. */
  dataFlow?: SegmentDataFlow[];
  notes: string[];
}

export interface GroupTraceCandidate {
  repo: string;
  id: string;
  name: string;
  filePath: string;
  startLine: number;
}

/**
 * `truncated: true` here means the answer is NOT authoritative — either the
 * crossing cap (`MAX_CROSSINGS_TO_TRY`) was hit so a connecting ContractLink
 * ranked beyond it may have been skipped, or the bridge itself never held part
 * of the group. Both read as "unknown", not as "no path exists";
 * `truncationReason` says which.
 */
export interface GroupTraceNotFoundResult extends GroupTraceCompleteness {
  status: 'not_found';
  group: string;
  role?: 'from' | 'to';
  query?: string;
  notes: string[];
  suggestion?: string;
}

export interface GroupTraceAmbiguousResult extends GroupTraceCompleteness {
  status: 'ambiguous';
  group: string;
  role: 'from' | 'to';
  candidates: GroupTraceCandidate[];
  notes: string[];
}

export interface GroupTraceErrorResult {
  status: 'error';
  group: string;
  error: string;
  notes: string[];
}

export type GroupTraceResult =
  | GroupTraceOkResult
  | GroupTraceNotFoundResult
  | GroupTraceAmbiguousResult
  | GroupTraceErrorResult;

/**
 * Centralized degraded-state messages so wording stays consistent and
 * testable. Kept as named constants/builders rather than inline strings.
 */
export const TRACE_NOTES = {
  noBridgeLink:
    'No ContractLink connects the two endpoints across repos — the call chain ' +
    'likely crosses a boundary the group bridge has not linked. Run group_sync, ' +
    'or check that both sides of the contract were extracted.',
  depthTruncated: (depth: number): string =>
    `Stopped at crossDepth ${depth}: more ContractLink boundary edges continue beyond ` +
    `this depth (truncated: true).`,
  noLocalPath: (repo: string): string =>
    `No directed CALLS/HAS_METHOD path within ${repo} for the resolved endpoints.`,
  noPdgLayer: (repo: string): string => `No PDG layer in ${repo}; call-level hops only.`,
  pdgRequested:
    'PDG enrichment was requested (experimental). Data-flow hops are intra-procedural ' +
    'and never cross the repo boundary.',
  pdgSameRepoNoop:
    'pdg:true has no effect for a same-repo trace — PDG data-flow enrichment only runs ' +
    'at a cross-repo ContractLink boundary.',
  crossingsCapped: (cap: number): string =>
    `More than ${cap} ContractLinks connect these repos; only the ${cap} highest-confidence ` +
    `crossings were tried. Narrow with from_uid/to_uid if the expected path was missed.`,
  degradedMembers: (repos: string[]): string =>
    `${repos.length} member repo(s) could not be queried (${repos.join(', ')}) — a not_found ` +
    `result may be incomplete; re-run once the repo(s) are indexed and available.`,
  fileBoundaryFallback:
    'A cross-repo boundary was anchored by contract FILE, not symbol — the HTTP (or other ' +
    'source-scan) contract carried no resolved symbolUid, so the endpoint was matched because ' +
    'it lives in the contract file. The boundary is file-level, not symbol-precise.',
  anonymousHandler: (route: string, location: string): string =>
    `The handler for ${route} is anonymous (no named symbol); reported by location ${location}. ` +
    `Pass a named function the handler calls as 'to' to trace deeper into the provider.`,
  destinationNoLink:
    'No outgoing HTTP ContractLink leaves this repo for any provider — the symbol may make no ' +
    'cross-repo HTTP call, or group_sync has not linked it. Pass a `to` for a symbol-to-symbol trace.',
  destinationNoReach:
    'An HTTP ContractLink leaves this repo, but `from` does not reach its consumer call site. ' +
    'Trace from the function that actually issues the request.',
  destinationMultiple:
    '`from` reaches more than one HTTP endpoint — the destination is ambiguous. The candidates ' +
    'are listed; pass `to`/`to_uid` to pick one, or trace from the exact calling function.',
  destinationAmbiguousFile:
    '`from`’s file makes more than one HTTP call and those consumer contracts carry no resolved ' +
    'symbolUid, so the specific destination cannot be determined (file-level, not symbol-precise). ' +
    'The candidates are listed; trace from the exact calling function or pass `to_uid`.',
} as const;

/**
 * Fold this bridge's completeness into the runtime-truncation flag a trace call
 * site already computed, and answer in the shared vocabulary.
 *
 * Precedence mirrors `runGroupImpact`: a runtime limit wins the reason, because
 * it is the cause the caller can act on (narrow the query, raise maxDepth),
 * while `'incomplete-sync'` needs a different remedy — `gitnexus group sync` —
 * and would otherwise mask it.
 *
 * Returns `{}` — not `{ truncated: false }` — when the answer is complete, so a
 * clean trace result keeps the exact shape it has always had.
 */
function traceCompleteness(
  bridge: CrossRepoCompleteness,
  runtimeTruncated: boolean,
): GroupTraceCompleteness {
  const repos = bridge.incompleteRepos.length > 0 ? { truncatedRepos: bridge.incompleteRepos } : {};
  // Through `truncationFields`, not hand-written: `riskEpistemic` must follow
  // `truncated` mechanically, and a third writer of that pair is how the
  // invariant drifts (#2787). The bridge branch re-spreads the helper's own
  // output rather than naming its fields.
  if (runtimeTruncated) return { ...truncationFields(true, 'partial'), ...repos };
  if (!bridge.truncated) return {};
  const { incompleteRepos: _incompleteRepos, ...fields } = bridge;
  return { ...fields, ...repos };
}

/**
 * The trace's declared scope for `crossRepoCompleteness`.
 *
 * A symbol-to-symbol trace asks about exactly two repos, so an unreadable third
 * member cannot make its answer a floor. A DESTINATION trace declares no `to`
 * at all — the call may land in any member — so every repo is in scope there,
 * which is why the predicate is built per call site rather than derived from
 * the endpoints inside the helper.
 */
function bridgeCompletenessFor(
  meta: BridgeMeta,
  inScope: (repoPath: string) => boolean,
): CrossRepoCompleteness {
  return crossRepoCompleteness({
    unreadableRepos: meta.unreadableRepos,
    missingRepos: meta.missingRepos,
    suppressedMatchStages: meta.suppressedMatchStages,
    provenanceUnknown: bridgeProvenanceUnknown(meta),
    inScope,
  });
}

/** Repo-relative path equality, tolerant of a leading "./" / "/" or a repo prefix. */
function sameFile(a: string, b: string): boolean {
  if (!a || !b) return false;
  const norm = (s: string): string => s.replace(/^\.?\//, '');
  const na = norm(a);
  const nb = norm(b);
  return na === nb || na.endsWith('/' + nb) || nb.endsWith('/' + na);
}

export interface RunGroupTraceDeps {
  port: GroupToolPort;
  gitnexusDir: string;
}

// ── Local single-repo trace result narrowing ─────────────────────────────

interface LocalTraceShape {
  status: string;
  from?: { name: string; filePath: string; startLine: number };
  to?: { name: string; filePath: string; startLine: number };
  hopCount?: number;
  hops?: Array<{ name: string; filePath: string; startLine: number }>;
  edges?: Array<{ relType: string; confidence: number }>;
}

function asLocalTrace(raw: unknown): LocalTraceShape | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.status !== 'string') return null;
  // Project the known fields (all optional but `status`) instead of a blanket
  // `as unknown as` cast. The per-field `unknown -> T` assertions trust the
  // single-repo `trace` port contract for the array element shapes.
  return {
    status: o.status,
    from: o.from as LocalTraceShape['from'],
    to: o.to as LocalTraceShape['to'],
    hopCount: typeof o.hopCount === 'number' ? o.hopCount : undefined,
    hops: Array.isArray(o.hops) ? (o.hops as LocalTraceShape['hops']) : undefined,
    edges: Array.isArray(o.edges) ? (o.edges as LocalTraceShape['edges']) : undefined,
  };
}

// ── Bridge outgoing query (trace-specific; keeps BOTH endpoints) ──────────

/**
 * Cap on ContractLinks attempted per outgoing repo. Each crossing can cost
 * up to two trace BFS queries, so an unbounded `bridge.lbug` (a repo that
 * shares many contracts) would otherwise drive an unbounded fan-out. Crossings
 * are confidence-sorted, so the cap keeps the strongest candidates; exceeding it
 * is surfaced via a note (no silent truncation). Generous because the per-unique
 * endpoint memoization in `stitchCrossRepo` already collapses most of the cost.
 */
const MAX_CROSSINGS_TO_TRY = 50;

// ORDER BY + LIMIT in the query so the cap keeps the highest-confidence
// crossings (LadybugDB has no rel-property index; this is the bound). One extra
// row (`+ 1`) lets the caller detect — and surface — truncation.
//
// Every ContractLink leaving a consumer repo, to ANY provider repo. Returns the
// provider's repo + symbol name so the endpoint can be reported even when it has
// no resolved symbolUid (an anonymous handler), and so multi-hop trace can use
// the same outgoing-edge query from each hop's repo.
/** 查询起点仓库所有跨仓契约链接的本地桥接 Cypher（已内含排序与 LIMIT 51）。 */
export const CY_CROSSINGS_FROM = `
MATCH (consumer:Contract)-[l:ContractLink]->(provider:Contract)
WHERE consumer.repo = $fromRepo
  AND consumer.role = 'consumer'
  AND provider.role = 'provider'
RETURN consumer.symbolUid AS consumerUid,
       provider.symbolUid AS providerUid,
       consumer.filePath AS consumerFile,
       provider.filePath AS providerFile,
       provider.repo AS providerRepo,
       provider.symbolName AS providerName,
       l.matchType AS matchType,
       l.confidence AS confidence,
       l.contractId AS contractId,
       consumer.type AS contractType,
       l.serviceName AS serviceName
ORDER BY l.confidence DESC, contractId, consumerUid, providerUid
LIMIT ${MAX_CROSSINGS_TO_TRY + 1}
`;

interface CrossingRow {
  consumerUid: string;
  providerUid: string;
  consumerFile: string;
  providerFile: string;
  matchType: string;
  confidence: number;
  contractId: string;
  contractType: string;
  /** Populated by the outgoing query (CY_CROSSINGS_FROM). */
  providerRepo?: string;
  providerName?: string;
  serviceName?: string;
}

/**
 * Sort a crossing list on the full crossing identity, then apply
 * `MAX_CROSSINGS_TO_TRY`.
 *
 * Both bridge queries already order by confidence DESC; this re-sorts
 * defensively so the cap keeps the strongest candidates even if a tuple-mode
 * driver reorders rows. The comparator mirrors BOTH queries' `ORDER BY`
 * key-for-key — a shorter comparator reproduces less than the order it is
 * defending, leaving ties on raw row order (#2787) — so it lives in one place
 * rather than being hand-synced across the two callers and two Cypher clauses.
 */
function capCrossings(all: CrossingRow[]): { crossings: CrossingRow[]; truncated: boolean } {
  all.sort(
    (a, b) =>
      b.confidence - a.confidence ||
      compareCodeUnits(a.contractId, b.contractId) ||
      compareCodeUnits(a.consumerUid, b.consumerUid) ||
      compareCodeUnits(a.providerUid, b.providerUid),
  );
  const truncated = all.length > MAX_CROSSINGS_TO_TRY;
  return {
    crossings: truncated ? all.slice(0, MAX_CROSSINGS_TO_TRY) : all,
    truncated,
  };
}

function destRowToCrossing(r: Record<string, unknown>): CrossingRow | null {
  const consumerUid = String(r.consumerUid ?? r[0] ?? '');
  const consumerFile = String(r.consumerFile ?? r[2] ?? '');
  if (!consumerUid && !consumerFile) return null;
  const rawServiceName =
    r.serviceName !== undefined ? r.serviceName : r[10] !== undefined ? r[10] : '';
  const serviceName = rawServiceName === null ? '' : String(rawServiceName);
  return {
    consumerUid,
    providerUid: String(r.providerUid ?? r[1] ?? ''),
    consumerFile,
    providerFile: String(r.providerFile ?? r[3] ?? ''),
    providerRepo: String(r.providerRepo ?? r[4] ?? ''),
    providerName: String(r.providerName ?? r[5] ?? ''),
    matchType: String(r.matchType ?? r[6] ?? 'exact'),
    confidence: Number(r.confidence ?? r[7] ?? 0),
    contractId: String(r.contractId ?? r[8] ?? ''),
    contractType: String(r.contractType ?? r[9] ?? 'custom'),
    ...(serviceName ? { serviceName } : {}),
  };
}

async function listCrossingsFrom(
  source: GroupAssociationSource,
  fromRepo: string,
): Promise<{ crossings: CrossingRow[]; truncated: boolean }> {
  const rows = await queryAssociationCrossingsFrom(
    source,
    fromRepo,
    MAX_CROSSINGS_TO_TRY + 1,
  );
  const all: CrossingRow[] = [];
  for (const raw of rows as unknown as Array<Record<string, unknown>>) {
    const c = destRowToCrossing(raw);
    if (c) all.push(c);
  }
  return capCrossings(all);
}

// ── Cross-member symbol resolution ───────────────────────────────────────

interface MemberHandle {
  repoPath: string;
  registryName: string;
  handle: GroupRepoHandle;
}

interface ResolvedEndpoint {
  member: MemberHandle;
  symbol: { id: string; name: string; filePath: string; startLine: number };
}

type ResolveAcrossOutcome =
  | { kind: 'ok'; endpoint: ResolvedEndpoint }
  | { kind: 'ambiguous'; candidates: GroupTraceCandidate[] }
  | { kind: 'not_found' };

/** Resolution result plus the member repos that could not be queried at all. */
interface ResolveAcrossResult {
  outcome: ResolveAcrossOutcome;
  /** repoPaths whose resolveSymbol threw (corrupt/unopenable DB) — distinct from "symbol absent". */
  degraded: string[];
}

/**
 * Resolve a symbol query across every member repo. Exactly one `ok` match and
 * no per-member ambiguity → resolved. Zero matches → not_found. Anything else
 * (multiple members match, or any member is itself ambiguous) → ambiguous, with
 * every candidate tagged by its repo so the caller can disambiguate.
 */
async function resolveAcrossMembers(
  port: GroupToolPort,
  members: MemberHandle[],
  query: { name?: string; uid?: string; file_path?: string },
): Promise<ResolveAcrossResult> {
  const okMatches: ResolvedEndpoint[] = [];
  const ambiguous: GroupTraceCandidate[] = [];
  const degraded: string[] = [];

  // Resolve the symbol in every member concurrently (each is an independent DB
  // read). Promise.all preserves member order, so the aggregated okMatches /
  // ambiguous sets are identical to a sequential walk — matching how
  // groupContext / groupQuery iterate members.
  const resolveSymbol = port.resolveSymbol;
  const perMember = await Promise.all(
    members.map(
      async (
        member,
      ): Promise<
        | { member: MemberHandle; outcome: GroupSymbolResolution }
        | { member: MemberHandle; failed: true }
        | null
      > => {
        if (!resolveSymbol) return null;
        try {
          return { member, outcome: await resolveSymbol(member.handle, query) };
        } catch {
          // A throw means the member's DB could not be queried — NOT that the
          // symbol is absent. Record it so a not_found can be flagged as
          // possibly-incomplete rather than asserting the symbol does not exist.
          return { member, failed: true };
        }
      },
    ),
  );

  for (const entry of perMember) {
    if (!entry) continue;
    if ('failed' in entry) {
      degraded.push(entry.member.repoPath);
      continue;
    }
    const { member, outcome } = entry;
    if (outcome.kind === 'ok') {
      okMatches.push({
        member,
        symbol: {
          id: outcome.symbol.id,
          name: outcome.symbol.name,
          filePath: outcome.symbol.filePath,
          startLine: outcome.symbol.startLine,
        },
      });
    } else if (outcome.kind === 'ambiguous') {
      for (const c of outcome.candidates) {
        ambiguous.push({
          repo: member.repoPath,
          id: c.id,
          name: c.name,
          filePath: c.filePath,
          startLine: c.startLine,
        });
      }
    }
  }

  if (okMatches.length === 1 && ambiguous.length === 0) {
    return { outcome: { kind: 'ok', endpoint: okMatches[0]! }, degraded };
  }
  if (okMatches.length === 0 && ambiguous.length === 0) {
    return { outcome: { kind: 'not_found' }, degraded };
  }
  // Multiple repos matched, or a member was internally ambiguous: surface all.
  const candidates = [
    ...okMatches.map((m) => ({
      repo: m.member.repoPath,
      id: m.symbol.id,
      name: m.symbol.name,
      filePath: m.symbol.filePath,
      startLine: m.symbol.startLine,
    })),
    ...ambiguous,
  ];
  return { outcome: { kind: 'ambiguous', candidates }, degraded };
}

// ── Stitching ────────────────────────────────────────────────────────────

function tagHops(hops: LocalTraceShape['hops'], repo: string): TraceHop[] {
  return (hops ?? []).map((h) => ({
    name: h.name,
    filePath: h.filePath,
    startLine: h.startLine,
    repo,
  }));
}

function endpointFrom(res: ResolvedEndpoint): GroupTraceEndpoint {
  return {
    name: res.symbol.name,
    filePath: res.symbol.filePath,
    startLine: res.symbol.startLine,
    repo: res.member.repoPath,
  };
}

// ── PDG enrichment (U4 hook) ─────────────────────────────────────────────

/**
 * Attach the intra-procedural REACHING_DEF data-flow for a boundary-adjacent
 * segment, when the caller opted in (`pdg:true`) and the repo has a PDG `flows`
 * layer. Returns `undefined` (no enrichment) plus a note when degraded.
 */
async function enrichSegment(
  port: GroupToolPort,
  member: MemberHandle,
  anchorUid: string,
  anchorName: string,
  limit: number,
  notes: string[],
): Promise<SegmentDataFlow | undefined> {
  const pdgFlows = port.pdgFlows;
  if (!pdgFlows) return undefined;
  let flow;
  try {
    flow = await pdgFlows(member.handle, { uid: anchorUid }, { limit });
  } catch {
    return undefined;
  }
  if (!flow.available) {
    notes.push(TRACE_NOTES.noPdgLayer(member.repoPath));
    return undefined;
  }
  if (flow.hops.length === 0) return undefined;
  return {
    repo: member.repoPath,
    anchor: anchorName,
    variable: flow.variable,
    hops: flow.hops,
    truncated: flow.truncated,
  };
}

// ── Param parsing ────────────────────────────────────────────────────────

interface ParsedTraceParams {
  name: string;
  from?: string;
  to?: string;
  from_uid?: string;
  to_uid?: string;
  from_file?: string;
  to_file?: string;
  maxDepth?: number;
  includeTests: boolean;
  pdg: boolean;
  pdgLimit: number;
  /** 本次跨仓追踪允许展开的最大 ContractLink 边界数。 */
  crossDepth: number;
  /** crossDepth 被钳制时的告警文本。 */
  crossDepthWarning?: string;
  /**
   * True when no `to`/`to_uid`/`to_file` was given: a *destination* trace that
   * follows `from`'s outgoing HTTP call across the bridge and reports where it
   * lands. This is how an anonymous handler (no nameable symbol) is reached.
   */
  destination: boolean;
}

const DEFAULT_PDG_FLOW_LIMIT = 50;
const MAX_PDG_FLOW_LIMIT = 200;

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() !== '' ? v : undefined;
}

function parseTraceParams(
  params: Record<string, unknown>,
): { ok: true; parsed: ParsedTraceParams } | { ok: false; error: string } {
  const name = String(params.name ?? '').trim();
  if (!name) return { ok: false, error: 'name is required' };
  const from = str(params.from);
  const to = str(params.to);
  const from_uid = str(params.from_uid);
  const to_uid = str(params.to_uid);
  const to_file = str(params.to_file);
  if (!from && !from_uid) return { ok: false, error: 'from (or from_uid) is required' };
  // No `to` at all → destination trace (trace `from` to its HTTP endpoint).
  const destination = !to && !to_uid && !to_file;
  const maxDepth =
    typeof params.maxDepth === 'number' && params.maxDepth > 0 ? params.maxDepth : undefined;
  const rawLimit =
    typeof params.limit === 'number' && params.limit > 0 ? params.limit : DEFAULT_PDG_FLOW_LIMIT;
  const { depth: crossDepth, warning: crossDepthWarning } = clampCrossDepth(params.crossDepth);
  return {
    ok: true,
    parsed: {
      name,
      from,
      to,
      from_uid,
      to_uid,
      from_file: str(params.from_file),
      to_file,
      maxDepth,
      includeTests: Boolean(params.includeTests),
      pdg: params.pdg === true,
      pdgLimit: Math.min(rawLimit, MAX_PDG_FLOW_LIMIT),
      crossDepth,
      crossDepthWarning,
      destination,
    },
  };
}

// ── Main entry ───────────────────────────────────────────────────────────

export async function runGroupTrace(
  deps: RunGroupTraceDeps,
  params: Record<string, unknown>,
): Promise<GroupTraceResult> {
  const parsedResult = parseTraceParams(params);
  if (parsedResult.ok === false) {
    return {
      status: 'error',
      group: String(params.name ?? ''),
      error: parsedResult.error,
      notes: [],
    };
  }
  const p = parsedResult.parsed;

  if (!deps.port.trace || !deps.port.resolveSymbol) {
    return {
      status: 'error',
      group: p.name,
      error: 'Cross-repo trace is not supported by this backend (trace/resolveSymbol unavailable).',
      notes: [],
    };
  }

  const groupDir = getGroupDir(deps.gitnexusDir, p.name);
  let config: GroupConfig;
  try {
    config = await resolveGroupConfig(p.name, deps.gitnexusDir);
  } catch (e) {
    if (e instanceof GroupNotFoundError) {
      return {
        status: 'error',
        group: p.name,
        error: `Group "${p.name}" not found. Run group_list to see configured groups.`,
        notes: [],
      };
    }
    return {
      status: 'error',
      group: p.name,
      error: e instanceof Error ? e.message : String(e),
      notes: [],
    };
  }

  // Resolve member handles up front, concurrently (each opens an independent
  // repo pool; order is preserved by Promise.all). A member that can't be
  // resolved is skipped — its absence only matters if an endpoint lived there,
  // which surfaces downstream as not_found.
  const resolvedMembers = await Promise.all(
    Object.entries(config.repos).map(
      async ([repoPath, registryName]): Promise<
        MemberHandle | { repoPath: string; failed: true }
      > => {
        try {
          const handle = await deps.port.resolveRepo(registryName);
          return { repoPath, registryName, handle };
        } catch {
          return { repoPath, failed: true };
        }
      },
    ),
  );
  const members: MemberHandle[] = [];
  const unreachableMembers: string[] = [];
  for (const m of resolvedMembers) {
    if ('failed' in m) unreachableMembers.push(m.repoPath);
    else members.push(m);
  }
  if (members.length === 0) {
    return {
      status: 'error',
      group: p.name,
      error: 'No resolvable repos in this group.',
      notes: [],
    };
  }

  // A not_found is only authoritative if every relevant member was actually
  // queryable. Members whose repo failed to resolve, or whose symbol query
  // threw, are tracked so a not_found can be flagged as possibly-incomplete
  // rather than asserting the symbol does not exist anywhere.
  const degradedNotes = (extra: string[]): string[] => {
    const all = [...new Set([...unreachableMembers, ...extra])];
    return all.length > 0 ? [TRACE_NOTES.degradedMembers(all)] : [];
  };

  const fromRes = await resolveAcrossMembers(deps.port, members, {
    name: p.from,
    uid: p.from_uid,
    file_path: p.from_file,
  });
  if (fromRes.outcome.kind === 'not_found') {
    return {
      status: 'not_found',
      group: p.name,
      role: 'from',
      query: p.from_uid ?? p.from,
      notes: degradedNotes(fromRes.degraded),
      suggestion:
        'Check the symbol name, pass from_uid for zero-ambiguity, or from_file to narrow.',
    };
  }
  if (fromRes.outcome.kind === 'ambiguous') {
    return {
      status: 'ambiguous',
      group: p.name,
      role: 'from',
      candidates: fromRes.outcome.candidates,
      notes: [],
    };
  }
  const fromEp = fromRes.outcome.endpoint;

  const memberByRepo = new Map<string, MemberHandle>(
    members.map((m): [string, MemberHandle] => [m.repoPath, m]),
  );

  // Destination trace: no `to` was given → follow `from`'s outgoing HTTP call
  // across the bridge and report where it lands. This is the only way to reach
  // a handler that has no nameable symbol (an inline anonymous route handler).
  if (p.destination) {
    return stitchToDestination(
      deps,
      p,
      fromEp,
      groupDir,
      degradedNotes(fromRes.degraded),
      memberByRepo,
    );
  }

  const toRes = await resolveAcrossMembers(deps.port, members, {
    name: p.to,
    uid: p.to_uid,
    file_path: p.to_file,
  });
  if (toRes.outcome.kind === 'not_found') {
    return {
      status: 'not_found',
      group: p.name,
      role: 'to',
      query: p.to_uid ?? p.to,
      notes: degradedNotes([...fromRes.degraded, ...toRes.degraded]),
      suggestion: 'Check the symbol name, pass to_uid for zero-ambiguity, or to_file to narrow.',
    };
  }
  if (toRes.outcome.kind === 'ambiguous') {
    return {
      status: 'ambiguous',
      group: p.name,
      role: 'to',
      candidates: toRes.outcome.candidates,
      notes: [],
    };
  }

  const toEp = toRes.outcome.endpoint;
  // Seed with degraded-member notes so a SUCCESSFUL trace is still flagged as
  // possibly-incomplete: group resolution is "unique among the members we could
  // query", so if a member that threw during resolveSymbol also holds `from`/`to`
  // the real answer could be ambiguous. Carries through same-repo and cross-repo
  // success, not just the not_found branches.
  const notes: string[] = degradedNotes([...fromRes.degraded, ...toRes.degraded]);

  // Same repo → single-repo trace, no crossing.
  if (fromEp.member.repoPath === toEp.member.repoPath) {
    return stitchSameRepo(deps.port, p, fromEp, toEp, notes);
  }

  // Different repos → cross one or more ContractLink boundaries.
  return stitchCrossRepo(deps, p, fromEp, toEp, groupDir, notes, memberByRepo);
}

async function stitchSameRepo(
  port: GroupToolPort,
  p: ParsedTraceParams,
  fromEp: ResolvedEndpoint,
  toEp: ResolvedEndpoint,
  notes: string[],
): Promise<GroupTraceResult> {
  // PDG enrichment only runs at a cross-repo boundary; tell the agent why a
  // same-repo trace returns no dataFlow even though pdg:true was passed.
  if (p.pdg) notes.push(TRACE_NOTES.pdgSameRepoNoop);
  const segRaw = await port.trace!(fromEp.member.handle, {
    from_uid: fromEp.symbol.id,
    to_uid: toEp.symbol.id,
    maxDepth: p.maxDepth,
    includeTests: p.includeTests,
  });
  const seg = asLocalTrace(segRaw);
  if (!seg || seg.status !== 'ok') {
    notes.push(TRACE_NOTES.noLocalPath(fromEp.member.repoPath));
    return {
      status: 'not_found',
      group: p.name,
      notes,
      suggestion:
        'Both endpoints resolve in the same repo but no directed path connects them. ' +
        'Try a higher maxDepth or inspect connections with context().',
    };
  }
  const hops = tagHops(seg.hops, fromEp.member.repoPath);
  const edges: TraceEdge[] = (seg.edges ?? []).map((e) => ({
    relType: e.relType,
    confidence: e.confidence,
  }));
  return {
    status: 'ok',
    group: p.name,
    from: endpointFrom(fromEp),
    to: endpointFrom(toEp),
    crossings: [],
    hopCount: edges.length,
    hops,
    edges,
    notes,
  };
}

interface SpecHop {
  crossing: CrossingRow;
  sourceRepo: string;
  sourceMember: MemberHandle;
  segment: LocalTraceShape;
  consumerUid: string;
  providerRepo: string;
  providerMember: MemberHandle;
  providerUid: string;
}

interface SpecState {
  repoPath: string;
  member: MemberHandle;
  anchorUid: string;
  anchorFile: string;
  hops: SpecHop[];
  depth: number;
  fileFallback: boolean;
}

function segEdges(seg: LocalTraceShape): TraceEdge[] {
  return (seg.edges ?? []).map((e) => ({ relType: e.relType, confidence: e.confidence }));
}

function toBridgeCrossing(
  fromRepo: string,
  toRepo: string,
  crossing: CrossingRow,
): BridgeCrossing {
  return {
    fromRepo,
    toRepo,
    contractId: crossing.contractId,
    contractType: crossing.contractType,
    matchType: crossing.matchType,
    confidence: crossing.confidence,
    ...(crossing.serviceName ? { serviceName: crossing.serviceName } : {}),
  };
}

async function stitchCrossRepo(
  deps: RunGroupTraceDeps,
  p: ParsedTraceParams,
  fromEp: ResolvedEndpoint,
  toEp: ResolvedEndpoint,
  groupDir: string,
  notes: string[],
  memberByRepo: Map<string, MemberHandle>,
): Promise<GroupTraceResult> {
  const source = await openGroupAssociation(p.name, groupDir);
  if ('error' in source) {
    return { status: 'error', group: p.name, error: source.error, notes };
  }

  if (p.crossDepthWarning) notes.push(p.crossDepthWarning);
  if (p.pdg) notes.push(TRACE_NOTES.pdgRequested);

  try {
    // Inside the `try`, like `runGroupImpact`'s equivalent: the lease taken by
    // `ensureBridgeReady` is released by this block's `finally` and nowhere
    // else.
    //
    // 单跳只声明 from/to 两仓；crossDepth>1 时中间仓库可以位于两者之间，
    // 因此需要按全部仓库评估完整性。
    const bridge = bridgeCompletenessFor(
      source.meta,
      p.crossDepth > 1
        ? () => true
        : (repoPath) =>
            repoInSubgroup(repoPath, fromEp.member.repoPath, true) ||
            repoInSubgroup(repoPath, toEp.member.repoPath, true),
    );

    const outgoingCache = new Map<string, { crossings: CrossingRow[]; truncated: boolean }>();
    let crossingsTruncated = false;
    let cappedNoted = false;
    const getOutgoing = async (repoPath: string) => {
      let cached = outgoingCache.get(repoPath);
      if (!cached) {
        cached = await listCrossingsFrom(source, repoPath);
        outgoingCache.set(repoPath, cached);
        if (cached.truncated) crossingsTruncated = true;
      }
      if (cached.truncated && !cappedNoted) {
        notes.push(TRACE_NOTES.crossingsCapped(MAX_CROSSINGS_TO_TRY));
        cappedNoted = true;
      }
      return cached;
    };

    const traceCache = new Map<string, LocalTraceShape | null>();
    const traceCached = async (
      member: MemberHandle,
      fromUid: string,
      toUid: string,
    ): Promise<LocalTraceShape | null> => {
      const key = `${member.repoPath}\0${fromUid}\0${toUid}`;
      if (traceCache.has(key)) return traceCache.get(key)!;
      const raw = await deps.port.trace!(member.handle, {
        from_uid: fromUid,
        to_uid: toUid,
        maxDepth: p.maxDepth,
        includeTests: p.includeTests,
      });
      const seg = asLocalTrace(raw);
      const r = seg && seg.status === 'ok' ? seg : null;
      traceCache.set(key, r);
      return r;
    };

    const buildOk = async (
      state: SpecState,
      finalSeg: LocalTraceShape,
    ): Promise<GroupTraceOkResult> => {
      const hopsOut: TraceHop[] = [];
      const edgesOut: TraceEdge[] = [];
      const crossingsOut: BridgeCrossing[] = [];

      for (const h of state.hops) {
        hopsOut.push(...tagHops(h.segment.hops, h.sourceRepo));
        edgesOut.push(...segEdges(h.segment));
        edgesOut.push({ relType: 'CONTRACT_LINK', confidence: h.crossing.confidence });
        crossingsOut.push(toBridgeCrossing(h.sourceRepo, h.providerRepo, h.crossing));
      }
      hopsOut.push(...tagHops(finalSeg.hops, toEp.member.repoPath));
      edgesOut.push(...segEdges(finalSeg));

      if (state.fileFallback) notes.push(TRACE_NOTES.fileBoundaryFallback);

      const dataFlow: SegmentDataFlow[] = [];
      if (p.pdg) {
        for (let i = 0; i < state.hops.length; i += 1) {
          const h = state.hops[i]!;
          const consumerHops = tagHops(h.segment.hops, h.sourceRepo);
          const dfConsumer = await enrichSegment(
            deps.port,
            h.sourceMember,
            h.consumerUid,
            consumerNameFromHops(consumerHops, h.consumerUid),
            p.pdgLimit,
            notes,
          );
          if (dfConsumer) dataFlow.push(dfConsumer);

          const providerSeg =
            i + 1 < state.hops.length ? state.hops[i + 1]!.segment : finalSeg;
          const providerHops = tagHops(providerSeg.hops, h.providerRepo);
          const dfProvider = await enrichSegment(
            deps.port,
            h.providerMember,
            h.providerUid,
            providerNameFromHops(providerHops),
            p.pdgLimit,
            notes,
          );
          if (dfProvider) dataFlow.push(dfProvider);
        }
      }

      return {
        status: 'ok',
        group: p.name,
        from: endpointFrom(fromEp),
        to: endpointFrom(toEp),
        crossings: crossingsOut,
        hopCount: edgesOut.length,
        hops: hopsOut,
        edges: edgesOut,
        // 找到路径时不得把 crossing cap 折叠进成功结果（保持既有语义）。
        ...traceCompleteness(bridge, false),
        notes,
        ...(dataFlow.length > 0 ? { dataFlow } : {}),
      };
    };

    const rootOutgoing = await getOutgoing(fromEp.member.repoPath);
    if (rootOutgoing.crossings.length === 0) {
      notes.push(TRACE_NOTES.noBridgeLink);
      return {
        status: 'not_found',
        group: p.name,
        ...traceCompleteness(bridge, false),
        notes,
        suggestion:
          'The endpoints live in different repos with no ContractLink between them. ' +
          'Run group_sync, or trace within a single repo.',
      };
    }

    // 访问集合：按 (fromRepo, contractId, toRepo, providerSymbolUid) 去重防环。
    const visitedKeys = new Set<string>();
    const frontierStates: SpecState[] = [];

    let currentLayer: SpecState[] = [
      {
        repoPath: fromEp.member.repoPath,
        member: fromEp.member,
        anchorUid: fromEp.symbol.id,
        anchorFile: fromEp.symbol.filePath,
        hops: [],
        depth: 0,
        fileFallback: false,
      },
    ];

    while (currentLayer.length > 0) {
      const nextLayer: SpecState[] = [];

      for (const state of currentLayer) {
        if (state.depth >= p.crossDepth) {
          frontierStates.push(state);
          continue;
        }
        const { crossings } = await getOutgoing(state.repoPath);

        for (const crossing of crossings) {
          const providerRepo = crossing.providerRepo ?? '';
          if (!providerRepo) continue;

          const key = `${state.repoPath}\0${crossing.contractId}\0${providerRepo}\0${crossing.providerUid ?? ''}`;
          if (visitedKeys.has(key)) continue;

          let consumerUid = crossing.consumerUid;
          let consumerViaFile = false;
          if (!consumerUid) {
            if (!sameFile(state.anchorFile, crossing.consumerFile)) continue;
            consumerUid = state.anchorUid;
            consumerViaFile = true;
          }
          const segA = await traceCached(state.member, state.anchorUid, consumerUid);
          if (!segA) continue;

          let providerUid = crossing.providerUid;
          let providerViaFile = false;
          if (!providerUid) {
            if (
              providerRepo === toEp.member.repoPath &&
              sameFile(toEp.symbol.filePath, crossing.providerFile)
            ) {
              providerUid = toEp.symbol.id;
              providerViaFile = true;
            } else {
              continue;
            }
          }
          let providerMember = memberByRepo.get(providerRepo);
          if (!providerMember && providerRepo === toEp.member.repoPath) {
            providerMember = toEp.member;
          }
          if (!providerMember) continue;

          visitedKeys.add(key);
          const hop: SpecHop = {
            crossing,
            sourceRepo: state.repoPath,
            sourceMember: state.member,
            segment: segA,
            consumerUid,
            providerRepo,
            providerMember,
            providerUid,
          };
          const child: SpecState = {
            repoPath: providerRepo,
            member: providerMember,
            anchorUid: providerUid,
            anchorFile: providerViaFile ? toEp.symbol.filePath : crossing.providerFile,
            hops: [...state.hops, hop],
            depth: state.depth + 1,
            fileFallback: state.fileFallback || consumerViaFile || providerViaFile,
          };

          if (providerRepo === toEp.member.repoPath) {
            const segB = await traceCached(providerMember, providerUid, toEp.symbol.id);
            if (segB) return buildOk(child, segB);
            if (child.depth >= p.crossDepth) frontierStates.push(child);
            else nextLayer.push(child);
            continue;
          }

          if (child.depth >= p.crossDepth) frontierStates.push(child);
          else nextLayer.push(child);
        }
      }

      currentLayer = nextLayer;
    }

    // 达到深度上限的边界状态若仍有可继续的有效出边，则 not_found 只是下界。
    const hasUsableTargetOutgoing = async (state: SpecState): Promise<boolean> => {
      const { crossings } = await getOutgoing(state.repoPath);
      for (const crossing of crossings) {
        const providerRepo = crossing.providerRepo ?? '';
        if (!providerRepo) continue;
        const key = `${state.repoPath}\0${crossing.contractId}\0${providerRepo}\0${crossing.providerUid ?? ''}`;
        if (visitedKeys.has(key)) continue;
        let consumerUid = crossing.consumerUid;
        if (!consumerUid) {
          if (!sameFile(state.anchorFile, crossing.consumerFile)) continue;
          consumerUid = state.anchorUid;
        }
        const segA = await traceCached(state.member, state.anchorUid, consumerUid);
        if (!segA) continue;
        let providerUid = crossing.providerUid;
        if (!providerUid) {
          if (
            !(
              providerRepo === toEp.member.repoPath &&
              sameFile(toEp.symbol.filePath, crossing.providerFile)
            )
          ) {
            continue;
          }
          providerUid = toEp.symbol.id;
        }
        if (!providerUid) continue;
        if (!memberByRepo.has(providerRepo) && providerRepo !== toEp.member.repoPath) continue;
        return true;
      }
      return false;
    };

    let depthTruncated = false;
    for (const state of frontierStates) {
      if (await hasUsableTargetOutgoing(state)) {
        depthTruncated = true;
        break;
      }
    }

    notes.push(TRACE_NOTES.noBridgeLink);
    if (depthTruncated) notes.push(TRACE_NOTES.depthTruncated(p.crossDepth));

    const runtimeTruncated = depthTruncated || crossingsTruncated;
    return {
      status: 'not_found',
      group: p.name,
      ...traceCompleteness(bridge, runtimeTruncated),
      notes,
      suggestion: crossingsTruncated
        ? `No connecting crossing among the ${MAX_CROSSINGS_TO_TRY} highest-confidence ` +
          'ContractLinks tried, but more exist (truncated:true) — narrow with from_uid/to_uid, ' +
          'or a higher maxDepth, before concluding no path exists.'
        : depthTruncated
          ? `No path found within crossDepth ${p.crossDepth} ContractLink boundaries; raise ` +
            'crossDepth (max 10) before concluding no path exists.'
          : 'A ContractLink exists between the repos, but no local path reaches the consumer ' +
            'call site or leaves the provider handler. Try a higher maxDepth.',
    };
  } catch (err) {
    if (source.kind === 'neo4j') {
      return {
        status: 'error',
        group: p.name,
        error: err instanceof Error ? err.message : String(err),
        notes,
      };
    }
    throw err;
  } finally {
    if (source.kind === 'local') await closeBridgeDb(source.handle);
  }
}

// A source-scan fallback leaves a file basename as the symbol name when it could
// not resolve a real handler (e.g. `routes.ts`). Match only KNOWN source-file
// extensions — NOT any dotted name — so a legitimate method-style handler name
// (`users.list`, `UserController.index`) is not misclassified as anonymous.
const FILE_BASENAME_RE =
  /\.(ts|tsx|js|jsx|mjs|cjs|py|go|php|java|kt|kts|rb|cs|rs|swift|dart|scala|c|cc|cpp|cxx|h|hpp|m|mm)$/i;

/**
 * A provider endpoint's display label. A resolved handler has a real function
 * name; the source-scan fallbacks leave a generic token (`'handler'`/`'fetch'`,
 * or `'route'` for an unresolved named-controller / closure Laravel route) or a
 * file basename. Those are treated as anonymous and shown as
 * `<METHOD /path handler>` so the endpoint is still identifiable by route. When
 * the bridge row carries a resolved `providerUid`, the name IS a real symbol —
 * the sentinel check is suppressed so a function genuinely named `handler` (or,
 * hypothetically, `route`) is not mislabeled anonymous.
 */
function providerLabel(
  providerName: string,
  contractId: string,
  providerUid: string,
): { label: string; anon: boolean } {
  const resolved = providerUid !== '';
  const generic =
    providerName === '' ||
    FILE_BASENAME_RE.test(providerName) ||
    (!resolved &&
      (providerName === 'handler' || providerName === 'fetch' || providerName === 'route'));
  return generic
    ? { label: `<${contractId} handler>`, anon: true }
    : { label: providerName, anon: false };
}

interface DestHop {
  crossing: CrossingRow;
  sourceRepo: string;
  segment: LocalTraceShape;
}

interface DestState {
  repoPath: string;
  member: MemberHandle;
  anchorUid: string;
  anchorFile: string;
  hops: DestHop[];
  depth: number;
  visited: Set<string>;
  fileLevel: boolean;
}

interface DestTerminal {
  hops: DestHop[];
  fileLevel: boolean;
  providerRepo: string;
  crossing: CrossingRow;
  label: string;
  anon: boolean;
}

/**
 * Destination trace: no `to` was given. Follow `from`'s outgoing HTTP call across
 * the bridge, hop by hop (up to crossDepth directed ContractLink boundaries),
 * and report the provider endpoint it lands on — by route + file when the
 * handler is anonymous (the only way to reach a handler with no symbol).
 */
async function stitchToDestination(
  deps: RunGroupTraceDeps,
  p: ParsedTraceParams,
  fromEp: ResolvedEndpoint,
  groupDir: string,
  degradedNoteList: string[],
  memberByRepo: Map<string, MemberHandle>,
): Promise<GroupTraceResult> {
  const source = await openGroupAssociation(p.name, groupDir);
  if ('error' in source) {
    return { status: 'error', group: p.name, error: source.error, notes: [] };
  }
  // Seed with degraded-member notes so EVERY outcome (success included) carries
  // them — a successful destination trace can still be incomplete if a member
  // repo could not be queried.
  const notes: string[] = [...degradedNoteList];
  if (p.crossDepthWarning) notes.push(p.crossDepthWarning);

  try {
    // Inside the `try` for the lease reason above `stitchCrossRepo`'s copy. A
    // destination trace declares NO `to`: the call may land in any member, so
    // every repo is in the query's scope.
    const bridge = bridgeCompletenessFor(source.meta, () => true);

    const outgoingCache = new Map<string, { crossings: CrossingRow[]; truncated: boolean }>();
    let crossingsTruncated = false;
    let cappedNoted = false;
    const getOutgoing = async (repoPath: string) => {
      let cached = outgoingCache.get(repoPath);
      if (!cached) {
        cached = await listCrossingsFrom(source, repoPath);
        outgoingCache.set(repoPath, cached);
        if (cached.truncated) crossingsTruncated = true;
      }
      if (cached.truncated && !cappedNoted) {
        notes.push(TRACE_NOTES.crossingsCapped(MAX_CROSSINGS_TO_TRY));
        cappedNoted = true;
      }
      return cached;
    };

    const traceCache = new Map<string, LocalTraceShape | null>();
    const traceCached = async (
      member: MemberHandle,
      fromUid: string,
      toUid: string,
    ): Promise<LocalTraceShape | null> => {
      const key = `${member.repoPath}\0${fromUid}\0${toUid}`;
      if (traceCache.has(key)) return traceCache.get(key)!;
      const raw = await deps.port.trace!(member.handle, {
        from_uid: fromUid,
        to_uid: toUid,
        maxDepth: p.maxDepth,
        includeTests: p.includeTests,
      });
      const seg = asLocalTrace(raw);
      const r = seg && seg.status === 'ok' ? seg : null;
      traceCache.set(key, r);
      return r;
    };

    const rootOutgoing = await getOutgoing(fromEp.member.repoPath);
    if (rootOutgoing.crossings.length === 0) {
      notes.push(TRACE_NOTES.destinationNoLink);
      return {
        status: 'not_found',
        group: p.name,
        role: 'to',
        query: p.from_uid ?? p.from,
        // Zero rows to cap, so only the bridge's own completeness can speak.
        ...traceCompleteness(bridge, false),
        notes,
        suggestion: 'Pass a `to` symbol for a symbol-to-symbol trace, or run group_sync.',
      };
    }

    let depthTruncated = false;
    const terminals: DestTerminal[] = [];

    const addTerminal = (state: DestState): void => {
      const last = state.hops[state.hops.length - 1];
      if (!last) return;
      const { label, anon } = providerLabel(
        last.crossing.providerName ?? '',
        last.crossing.contractId,
        last.crossing.providerUid ?? '',
      );
      terminals.push({
        hops: state.hops,
        fileLevel: state.fileLevel,
        providerRepo: last.crossing.providerRepo ?? '',
        crossing: last.crossing,
        label,
        anon,
      });
    };

    const hasUsableOutgoing = async (state: DestState): Promise<boolean> => {
      const { crossings } = await getOutgoing(state.repoPath);
      for (const crossing of crossings) {
        const providerRepo = crossing.providerRepo ?? '';
        const key = `${state.repoPath}\0${crossing.contractId}\0${providerRepo}\0${crossing.providerUid ?? ''}`;
        if (state.visited.has(key)) continue;
        let consumerUid = crossing.consumerUid;
        if (!consumerUid) {
          if (!sameFile(state.anchorFile, crossing.consumerFile)) continue;
          consumerUid = state.anchorUid;
        }
        const segA = await traceCached(state.member, state.anchorUid, consumerUid);
        if (segA) return true;
      }
      return false;
    };

    async function explore(state: DestState): Promise<void> {
      if (state.depth >= p.crossDepth) {
        if (await hasUsableOutgoing(state)) depthTruncated = true;
        addTerminal(state);
        return;
      }

      const { crossings } = await getOutgoing(state.repoPath);
      let expanded = false;

      for (const crossing of crossings) {
        const providerRepo = crossing.providerRepo ?? '';
        const key = `${state.repoPath}\0${crossing.contractId}\0${providerRepo}\0${crossing.providerUid ?? ''}`;
        if (state.visited.has(key)) continue;

        let consumerUid = crossing.consumerUid;
        let consumerViaFile = false;
        if (!consumerUid) {
          if (!sameFile(state.anchorFile, crossing.consumerFile)) continue;
          consumerUid = state.anchorUid;
          consumerViaFile = true;
        }
        const segA = await traceCached(state.member, state.anchorUid, consumerUid);
        if (!segA) continue;

        const childVisited = new Set(state.visited);
        childVisited.add(key);
        const child: DestState = {
          repoPath: providerRepo,
          member: memberByRepo.get(providerRepo) ?? state.member,
          anchorUid: crossing.providerUid ?? '',
          anchorFile: crossing.providerFile,
          hops: [
            ...state.hops,
            { crossing, sourceRepo: state.repoPath, segment: segA },
          ],
          depth: state.depth + 1,
          visited: childVisited,
          fileLevel: state.fileLevel || consumerViaFile,
        };
        expanded = true;

        const providerUid = crossing.providerUid ?? '';
        const providerMember = providerRepo ? memberByRepo.get(providerRepo) : undefined;
        if (providerUid && providerMember) {
          await explore(child);
        } else {
          addTerminal(child);
        }
      }

      if (!expanded && state.hops.length > 0) addTerminal(state);
    }

    const rootState: DestState = {
      repoPath: fromEp.member.repoPath,
      member: fromEp.member,
      anchorUid: fromEp.symbol.id,
      anchorFile: fromEp.symbol.filePath,
      hops: [],
      depth: 0,
      visited: new Set(),
      fileLevel: false,
    };
    await explore(rootState);

    if (depthTruncated) notes.push(TRACE_NOTES.depthTruncated(p.crossDepth));
    const runtimeTruncated = depthTruncated || crossingsTruncated;

    const endpointKey = (t: DestTerminal): string => `${t.providerRepo} ${t.crossing.contractId}`;
    const distinct = (list: DestTerminal[]): DestTerminal[] => {
      const seen = new Set<string>();
      const out: DestTerminal[] = [];
      for (const t of list) {
        const k = endpointKey(t);
        if (!seen.has(k)) {
          seen.add(k);
          out.push(t);
        }
      }
      return out;
    };
    const candidatesFrom = (list: DestTerminal[]): GroupTraceCandidate[] =>
      distinct(list).map((t) => ({
        repo: t.providerRepo,
        id: t.crossing.contractId,
        name: t.label,
        filePath: t.crossing.providerFile,
        startLine: 0,
      }));

    const buildOk = (t: DestTerminal): GroupTraceOkResult => {
      const hopsOut: TraceHop[] = [];
      const edgesOut: TraceEdge[] = [];
      const crossingsOut: BridgeCrossing[] = [];
      for (const h of t.hops) {
        hopsOut.push(...tagHops(h.segment.hops, h.sourceRepo));
        edgesOut.push(...segEdges(h.segment));
        edgesOut.push({ relType: 'CONTRACT_LINK', confidence: h.crossing.confidence });
        crossingsOut.push(
          toBridgeCrossing(h.sourceRepo, h.crossing.providerRepo ?? '', h.crossing),
        );
      }
      hopsOut.push({
        name: t.label,
        filePath: t.crossing.providerFile,
        startLine: 0,
        repo: t.providerRepo,
      });
      const resultNotes = [...notes];
      if (t.fileLevel) resultNotes.push(TRACE_NOTES.fileBoundaryFallback);
      if (t.anon) {
        resultNotes.push(
          TRACE_NOTES.anonymousHandler(
            t.crossing.contractId,
            `${t.providerRepo}:${t.crossing.providerFile}`,
          ),
        );
      }
      return {
        status: 'ok',
        group: p.name,
        from: endpointFrom(fromEp),
        to: {
          name: t.label,
          filePath: t.crossing.providerFile,
          startLine: 0,
          repo: t.providerRepo,
        },
        crossings: crossingsOut,
        hopCount: edgesOut.length,
        hops: hopsOut,
        edges: edgesOut,
        ...traceCompleteness(bridge, runtimeTruncated),
        notes: resultNotes,
      };
    };

    // Precise hits win. Crossings are pre-sorted by confidence, so the first
    // distinct precise hit is the strongest.
    const precise = distinct(terminals.filter((t) => !t.fileLevel));
    if (precise.length === 1) return buildOk(precise[0]!);
    if (precise.length > 1) {
      return {
        status: 'ambiguous',
        group: p.name,
        role: 'to',
        candidates: candidatesFrom(precise),
        ...traceCompleteness(bridge, runtimeTruncated),
        notes: [...notes, TRACE_NOTES.destinationMultiple],
      };
    }
    const fileLevelHits = distinct(terminals.filter((t) => t.fileLevel));
    if (fileLevelHits.length === 1) return buildOk(fileLevelHits[0]!);
    if (fileLevelHits.length > 1) {
      return {
        status: 'ambiguous',
        group: p.name,
        role: 'to',
        candidates: candidatesFrom(fileLevelHits),
        ...traceCompleteness(bridge, runtimeTruncated),
        notes: [...notes, TRACE_NOTES.destinationAmbiguousFile],
      };
    }

    notes.push(TRACE_NOTES.destinationNoReach);
    return {
      status: 'not_found',
      group: p.name,
      role: 'to',
      query: p.from_uid ?? p.from,
      ...traceCompleteness(bridge, runtimeTruncated),
      notes,
      suggestion: 'Trace from the function that issues the HTTP request, or pass a `to` symbol.',
    };
  } catch (err) {
    if (source.kind === 'neo4j') {
      return {
        status: 'error',
        group: p.name,
        error: err instanceof Error ? err.message : String(err),
        notes,
      };
    }
    throw err;
  } finally {
    if (source.kind === 'local') await closeBridgeDb(source.handle);
  }
}

/** The consumer call site is the last hop of segment A; fall back to the uid. */
function consumerNameFromHops(hopsA: TraceHop[], consumerUid: string): string {
  return hopsA.length > 0 ? hopsA[hopsA.length - 1]!.name : consumerUid;
}

/** The provider handler is the first hop of segment B. */
function providerNameFromHops(hopsB: TraceHop[]): string {
  return hopsB.length > 0 ? hopsB[0]!.name : 'provider';
}

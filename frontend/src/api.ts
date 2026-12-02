// Typed client for the Scriptorium backend. All calls go through the `/api`
// prefix, which Vite proxies to the FastAPI backend in dev (see vite.config.ts).
// Reads come from the local card catalog (never live Scryfall); writes inscribe
// into the local inventory.

export const FINISHES = ['nonfoil', 'foil', 'etched'] as const
export type Finish = (typeof FINISHES)[number]

export const CONDITIONS = ['NM', 'LP', 'MP', 'HP', 'DMG'] as const
export type Condition = (typeof CONDITIONS)[number]

/** Scryfall's `image_uris` (size name to URL), or null when the card has none. */
export type ImageUris = Record<string, string> | null

/** A single printing as served by the card catalog endpoints. */
export interface CardPrinting {
  scryfall_id: string
  name: string
  set_code: string
  set_name: string
  collector_number: string
  rarity: string
  finishes: string[] | null
  image_uris: ImageUris
}

export interface SearchResponse {
  results: CardPrinting[]
  total: number
  limit: number
  offset: number
}

/** Body for inscribing a card into the collection (POST /inventory). */
export interface InscribeRequest {
  scryfall_id: string
  quantity: number
  finish: Finish
  condition: Condition
  location?: string | null
}

/**
 * How a folio's copies split between Tomes and the shelf. Reservation is
 * computed at read time from the Tomes that claim cards (ADR 0020), so
 * `available` is `owned - reserved` and never goes below zero.
 */
export interface FolioCounts {
  owned: number
  reserved: number
  available: number
}

/** An inventory lot (one acquisition), enriched with a nested card object. */
export interface InventoryLot {
  id: number
  scryfall_id: string
  quantity: number
  finish: string
  condition: string
  language: string
  location: string | null
  acquired_at: string | null
  price_paid: string | null
  notes: string | null
  tags: string[] | null
  card: {
    name: string
    set_code: string
    set_name: string
    collector_number: string
    rarity: string
    image_uris: ImageUris
  }
  /** Counts for the lot's whole (printing, finish) folio, not this lot alone. */
  folio: FolioCounts
}

/** Raised on a non-2xx response so callers can surface a message. */
export class ApiError extends Error {
  readonly status: number
  /** The backend's `detail` (FastAPI error body), when present. */
  readonly detail?: string

  constructor(message: string, status: number, detail?: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.detail = detail
  }
}

/** Pull FastAPI's `{ detail }` off an error response, tolerant of any body. */
async function errorDetail(res: Response): Promise<string | undefined> {
  try {
    const body = (await res.json()) as { detail?: unknown }
    if (typeof body.detail === 'string') return body.detail
    // Structured details (e.g. the bulk-inscribe 422 `{message, unknown}`) carry
    // a human sentence in `message` — surface that, not the raw JSON blob.
    if (body.detail != null && typeof body.detail === 'object') {
      const message = (body.detail as { message?: unknown }).message
      if (typeof message === 'string') return message
    }
    if (body.detail != null) return JSON.stringify(body.detail)
  } catch {
    // Non-JSON body; the status code alone will have to do.
  }
  return undefined
}

async function send(path: string, init?: RequestInit): Promise<Response> {
  const res = await fetch(`/api${path}`, init)
  if (!res.ok) {
    const detail = await errorDetail(res)
    throw new ApiError(
      detail ?? `Request to ${path} failed (${res.status})`,
      res.status,
      detail,
    )
  }
  return res
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  return (await (await send(path, init)).json()) as T
}

/** Like `request`, for endpoints that answer 204 with no body to parse. */
async function requestVoid(path: string, init?: RequestInit): Promise<void> {
  await send(path, init)
}

/**
 * Distinct card names matching `query`, for type-ahead. A blank query gives an
 * empty list.
 */
export async function autocompleteNames(
  query: string,
  signal?: AbortSignal,
): Promise<string[]> {
  if (!query.trim()) return []
  const body = await request<{ names: string[] }>(
    `/cards/autocomplete?q=${encodeURIComponent(query)}`,
    { signal },
  )
  return body.names
}

/** Max search rows we fetch before filtering to exact-name printings. */
export const PRINTINGS_SCAN_LIMIT = 100

export interface PrintingsResult {
  printings: CardPrinting[]
  /**
   * True when the catalog held more search matches than we scanned, so some
   * exact-name printings may be missing (fuzzy matches aren't exact-ranked).
   * The UI surfaces this rather than silently showing a partial list.
   */
  truncated: boolean
}

/**
 * Printings of a card by exact name. The catalog's search is substring/fuzzy,
 * so we over-fetch and filter to the exact (case-insensitive) name — that is
 * the set of printings the user can actually inscribe for the chosen card.
 */
export async function searchPrintings(
  name: string,
  signal?: AbortSignal,
): Promise<PrintingsResult> {
  if (!name.trim()) return { printings: [], truncated: false }
  const body = await request<SearchResponse>(
    `/cards/search?q=${encodeURIComponent(name)}&limit=${PRINTINGS_SCAN_LIMIT}`,
    { signal },
  )
  const target = name.trim().toLowerCase()
  const printings = body.results.filter((p) => p.name.toLowerCase() === target)
  return { printings, truncated: body.total > body.results.length }
}

/** Inscribe a card into the collection. */
export async function inscribe(body: InscribeRequest): Promise<InventoryLot> {
  return request<InventoryLot>('/inventory', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

// --- Bulk onboarding: decklist paste (VEG-414) -----------------------------

/** Max rows the backend accepts in one resolve/bulk batch (mirrors the API). */
export const MAX_BULK_ROWS = 10000

/** One parsed decklist line, ready to become a resolve entry. */
export interface ParsedLine {
  line_number: number
  name: string
  quantity: number
  set_code: string | null
  collector_number: string | null
}

/** A decklist line the parser could not read — surfaced, never dropped. */
export interface ParseProblem {
  line_number: number
  text: string
  reason: string
}

export interface ParseResult {
  entries: ParsedLine[]
  problems: ParseProblem[]
}

/** Parse pasted decklist text into entries + per-line problems (no catalog). */
export async function parseDecklist(text: string): Promise<ParseResult> {
  return request<ParseResult>('/onboarding/parse', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
  })
}

/** One entry to resolve against the catalog. Mirrors the backend RawEntry. */
export interface ResolveEntry {
  name: string
  set_code?: string | null
  collector_number?: string | null
  quantity?: number
  // CSV imports (VEG-415): an exact printing pin, or an edition display name.
  scryfall_id?: string | null
  set_name?: string | null
  // CSV lot columns (VEG-614), echoed back for the inscribe step.
  location?: string | null
  notes?: string | null
  tags?: string[] | null
  acquired_at?: string | null
  price_paid?: string | null
}

export type ResolutionStatus = 'matched' | 'ambiguous' | 'unmatched'

/** How one entry resolved: a single match, several candidates, or nothing. */
export interface ResolveResult {
  // Echoed back verbatim — the backend serializes the whole RawEntry, so the
  // acquisition fields are present even though the decklist flow doesn't set them.
  input: ResolveEntry & {
    quantity: number
    finish: string | null
    condition: string | null
    language: string | null
    scryfall_id?: string | null
    set_name?: string | null
  }
  status: ResolutionStatus
  match: CardPrinting | null
  candidates: CardPrinting[]
}

export interface ResolveResponse {
  results: ResolveResult[]
  summary: Record<ResolutionStatus, number>
}

/** Resolve parsed entries to catalog printings; writes nothing. */
export async function resolveDecklist(
  entries: ResolveEntry[],
): Promise<ResolveResponse> {
  return request<ResolveResponse>('/onboarding/resolve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ entries }),
  })
}

/** One resolved row to inscribe in the atomic bulk batch. */
export interface BulkInscribeRow {
  scryfall_id: string
  quantity: number
  finish: Finish
  condition: Condition
  language?: string
  location?: string | null
  acquired_at?: string | null
  price_paid?: string | null
  notes?: string | null
  tags?: string[] | null
}

export interface BulkInscribeResponse {
  created: InventoryLot[]
  count: number
}

/** Inscribe many resolved rows in one all-or-nothing batch. */
export async function inscribeBulk(
  rows: BulkInscribeRow[],
): Promise<BulkInscribeResponse> {
  return request<BulkInscribeResponse>('/inventory/bulk', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ rows }),
  })
}

// --- Bulk onboarding: CSV import (VEG-415) ---------------------------------

/** Collection-export CSV sources we can parse. */
export const CSV_SOURCES = ['manabox', 'deckbox', 'archidekt'] as const
export type CsvSource = (typeof CSV_SOURCES)[number]

/** One normalized CSV row, shaped to become a resolve entry. */
export interface CsvRow {
  row_number: number
  name: string
  quantity: number
  set_code: string | null
  set_name: string | null
  collector_number: string | null
  scryfall_id: string | null
  finish: string | null
  condition: string | null
  language: string | null
  location: string | null
  notes: string | null
  tags: string[] | null
  acquired_at: string | null
  price_paid: string | null
}

/** A CSV data row the parser could not read — surfaced, never dropped. */
export interface CsvProblem {
  row_number: number
  text: string
  reason: string
}

export interface CsvParseResult {
  format: CsvSource
  entries: CsvRow[]
  problems: CsvProblem[]
}

/**
 * Parse a collection CSV into normalized rows + per-row problems. `format`
 * overrides header auto-detection (for a hand-edited or unrecognized export).
 * An unrecognized header with no override throws an ApiError (422).
 */
export async function parseCsv(
  text: string,
  format?: CsvSource,
): Promise<CsvParseResult> {
  return request<CsvParseResult>('/onboarding/parse-csv', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, format }),
  })
}

// --- Browsing and managing the collection (VEG-220) ------------------------

/** Default page size for the Catalog list; the backend caps `limit` at 200. */
export const CATALOG_PAGE_SIZE = 25

export interface InventoryListResponse {
  results: InventoryLot[]
  total: number
  limit: number
  offset: number
}

/** The four fields PATCH /inventory/{id} accepts. Omitted keys stay unchanged. */
export interface LotPatch {
  quantity?: number
  condition?: Condition
  location?: string | null
  notes?: string | null
}

/** One (finish, condition, language) folio group within a single printing. */
export interface FolioRollup {
  finish: string
  condition: string
  language: string
  quantity: number
  lots: number
}

/** One printing's share of a card's total ownership. */
export interface PrintingOwnership {
  scryfall_id: string
  set_code: string
  set_name: string
  collector_number: string
  rarity: string
  quantity: number
  lots: number
  /** Copies of this printing, any finish, that claiming Tomes hold. */
  reserved: number
  /** Copies of this printing left free for another Tome. */
  available: number
}

/**
 * A whole card's ownership, summed over every printing of it. `grouping` says
 * how the backend tied the printings together: by Scryfall's `oracle_id`, or by
 * card name when the catalog row has no oracle_id to group on.
 */
export interface AcrossPrintings {
  grouping: 'oracle_id' | 'name'
  oracle_id: string | null
  name: string
  total_quantity: number
  printing_count: number
  printings: PrintingOwnership[]
}

/** One finish of a printing: copies owned, held by Tomes, and free. */
export interface FolioReservation extends FolioCounts {
  finish: string
}

/** GET /inventory/card/{id}: one printing's lots, its folio rollup, and the
 *  same card's total across every printing. */
export interface OwnedForPrinting {
  scryfall_id: string
  card: InventoryLot['card'] | null
  lots: InventoryLot[]
  rollup: FolioRollup[]
  /** Per-finish reservation counts for this printing. */
  reservations: FolioReservation[]
  total_quantity: number
  across_printings: AcrossPrintings | null
}

/** One page of owned lots, newest first. */
export async function listInventory(
  offset = 0,
  limit: number = CATALOG_PAGE_SIZE,
): Promise<InventoryListResponse> {
  return request<InventoryListResponse>(
    `/inventory?limit=${limit}&offset=${offset}`,
  )
}

/** One lot by id. Throws ApiError 404 when it does not exist. */
export async function getLot(lotId: number): Promise<InventoryLot> {
  return request<InventoryLot>(`/inventory/${lotId}`)
}

/** Amend a lot; returns the updated record. */
export async function updateLot(
  lotId: number,
  patch: LotPatch,
): Promise<InventoryLot> {
  return request<InventoryLot>(`/inventory/${lotId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  })
}

/** Remove a lot from the collection. Answers 204, so there is nothing to read. */
export async function deleteLot(lotId: number): Promise<void> {
  return requestVoid(`/inventory/${lotId}`, { method: 'DELETE' })
}

/** Everything owned of one printing, plus the card-level cross-printing total. */
export async function ownedForPrinting(
  scryfallId: string,
): Promise<OwnedForPrinting> {
  return request<OwnedForPrinting>(
    `/inventory/card/${encodeURIComponent(scryfallId)}`,
  )
}

// --- The Index (VEG-227, VEG-228) ------------------------------------------

/** Folios per page in The Index. Divides into 2, 3, 4 and 6 grid columns. */
export const INDEX_PAGE_SIZE = 24

/** Color filter values. `C` means colorless in both color parameters. */
export const COLORS = ['W', 'U', 'B', 'R', 'G', 'C'] as const
export type Color = (typeof COLORS)[number]

/** Sort keys the search accepts. Price is not one yet (ADR 0021). */
export const SORT_KEYS = ['added', 'name', 'set', 'quantity'] as const
export type SortKey = (typeof SORT_KEYS)[number]
export type SortOrder = 'asc' | 'desc'

/**
 * One folio (printing plus finish) as GET /inventory/search returns it. The
 * lots of the folio collapse into one row, and every number on it counts the
 * whole folio even when a filter matched only one of its lots.
 */
export interface SearchFolio {
  scryfall_id: string
  finish: Finish
  quantity: number
  lots: number
  conditions: string[]
  locations: string[]
  tags: string[]
  card: InventoryLot['card']
  reserved: number
  available: number
}

/**
 * Query parameters for GET /inventory/search, named as the API names them.
 * A list matches any of its values; different fields combine with AND.
 * `color_identity` keeps cards whose identity fits within the colors given.
 */
export interface SearchParams {
  name?: string
  set?: string[]
  colors?: Color[]
  color_identity?: Color[]
  type?: string
  tag?: string[]
  location?: string[]
  finish?: Finish[]
  condition?: Condition[]
  sort?: SortKey
  order?: SortOrder
  limit?: number
  offset?: number
}

export interface SearchFoliosResponse {
  results: SearchFolio[]
  total: number
  limit: number
  offset: number
}

/** One page of owned folios matching `params`. */
export async function searchFolios(
  params: SearchParams,
  signal?: AbortSignal,
): Promise<SearchFoliosResponse> {
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === '') continue
    if (Array.isArray(value)) {
      for (const item of value) query.append(key, item)
    } else {
      query.append(key, String(value))
    }
  }
  const qs = query.toString()
  return request<SearchFoliosResponse>(
    qs === '' ? '/inventory/search' : `/inventory/search?${qs}`,
    { signal },
  )
}

/** The values each list facet can take, with how many folios carry each. */
export interface Facets {
  sets: { set_code: string; set_name: string; folios: number }[]
  locations: { location: string; folios: number }[]
  tags: { tag: string; folios: number }[]
}

/** Distinct owned sets, Volumes and tags, for The Index's filter sidebar. */
export async function listFacets(): Promise<Facets> {
  return request<Facets>('/inventory/facets')
}

// --- Tomes (VEG-223, VEG-224, VEG-225) -------------------------------------

export const DECK_STATUSES = [
  'in_progress',
  'active',
  'playtest',
  'shelved',
] as const
export type DeckStatus = (typeof DECK_STATUSES)[number]

/** Boards in the order the backend ranks them (commander first). */
export const BOARDS = [
  'commander',
  'companion',
  'main',
  'sideboard',
  'maybeboard',
] as const
export type Board = (typeof BOARDS)[number]

/** A Tome as the API returns it. */
export interface Deck {
  id: number
  name: string
  format: string | null
  status: DeckStatus
  claims_cards: boolean
  notes: string | null
  changelog: string | null
  created_at: string
  updated_at: string
}

/** One entry of GET /decks: the Tome plus its copy count, maybeboard excluded. */
export interface DeckListEntry extends Deck {
  card_count: number
}

/** The card display object on a slot or breakdown line. */
export interface SlotCard {
  name: string
  set_code: string
  set_name: string
  collector_number: string
  rarity: string
  image_uris: ImageUris
  type_line: string | null
  mana_cost: string | null
  cmc: number | null
}

/** One (printing, finish, board) row of a Tome with its copy count. */
export interface DeckSlot {
  id: number
  deck_id: number
  scryfall_id: string
  finish: Finish
  board: Board
  quantity: number
  card: SlotCard
}

/** GET /decks/{id}: the Tome and every slot in it. */
export interface DeckWithCards extends Deck {
  cards: DeckSlot[]
}

export interface DeckCreate {
  name: string
  format?: string | null
  status?: DeckStatus
  claims_cards?: boolean
  notes?: string | null
  changelog?: string | null
}

/** PATCH /decks/{id}. Omitted keys stay; null clears format, notes, changelog. */
export type DeckPatch = Partial<DeckCreate>

export interface SlotCreate {
  scryfall_id: string
  finish?: Finish
  board?: Board
  quantity?: number
}

export type SlotPatch = Partial<SlotCreate>

/** One slot's owned versus needed. `swap_hint` is set only when needed > 0. */
export interface BreakdownLine {
  id: number
  board: Board
  scryfall_id: string
  finish: Finish
  quantity: number
  owned: number
  available: number
  have: number
  needed: number
  card: SlotCard
  swap_hint: AcrossPrintings | null
}

export interface Breakdown {
  deck_id: number
  lines: BreakdownLine[]
  totals: { cards: number; have: number; needed: number }
}

function jsonBody(method: string, body: unknown): RequestInit {
  return {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }
}

/** Every Tome, newest first. */
export async function listDecks(): Promise<DeckListEntry[]> {
  return request<DeckListEntry[]>('/decks')
}

/** One Tome with its slots, ordered by board then card name. */
export async function getDeck(deckId: number): Promise<DeckWithCards> {
  return request<DeckWithCards>(`/decks/${deckId}`)
}

export async function createDeck(body: DeckCreate): Promise<Deck> {
  return request<Deck>('/decks', jsonBody('POST', body))
}

export async function updateDeck(
  deckId: number,
  patch: DeckPatch,
): Promise<Deck> {
  return request<Deck>(`/decks/${deckId}`, jsonBody('PATCH', patch))
}

export async function deleteDeck(deckId: number): Promise<void> {
  return requestVoid(`/decks/${deckId}`, { method: 'DELETE' })
}

/** Add copies to a Tome. A slot already holding the tuple grows instead. */
export async function addSlot(
  deckId: number,
  body: SlotCreate,
): Promise<DeckSlot> {
  return request<DeckSlot>(`/decks/${deckId}/cards`, jsonBody('POST', body))
}

export async function updateSlot(
  deckId: number,
  slotId: number,
  patch: SlotPatch,
): Promise<DeckSlot> {
  return request<DeckSlot>(
    `/decks/${deckId}/cards/${slotId}`,
    jsonBody('PATCH', patch),
  )
}

export async function deleteSlot(
  deckId: number,
  slotId: number,
): Promise<void> {
  return requestVoid(`/decks/${deckId}/cards/${slotId}`, { method: 'DELETE' })
}

export async function getBreakdown(deckId: number): Promise<Breakdown> {
  return request<Breakdown>(`/decks/${deckId}/breakdown`)
}

// --- Safekeeping (VEG-281) --------------------------------------------------

/**
 * Why a copy was sealed. By hand, by the app before a schema migration, or by
 * the app as its daily copy.
 */
export type BackupReason = 'manual' | 'premigration' | 'daily'

/** One sealed copy of the database file. */
export interface Backup {
  /** Such as `scriptorium-20261015T142233Z-v6-manual.db`. */
  filename: string
  /** Absolute path on disk. */
  path: string
  reason: BackupReason
  created_at: string
  schema_version: number
  size_bytes: number
}

export interface BackupList {
  /** Absolute path of the folder the copies sit in. */
  directory: string
  /** How many copies sealed by hand are retained. */
  keep: number
  /** How many copies sealed before a migration are retained. */
  premigration_keep: number
  /** How many daily copies are retained. */
  daily_keep: number
  /** Newest first. */
  backups: Backup[]
}

/** Plain links rather than fetches. The browser saves the attachment itself. */
export const EXPORT_CSV_URL = '/api/archive/export.csv'
export const EXPORT_JSON_URL = '/api/archive/export.json'

export async function listBackups(): Promise<BackupList> {
  return request<BackupList>('/archive/backups')
}

/** Seal a copy now. Answers 409 while a catalog refresh holds the database. */
export async function createBackup(): Promise<Backup> {
  return request<Backup>('/archive/backups', { method: 'POST' })
}

// --- The scanner (VEG-230) --------------------------------------------------

/** One name the scanner read off a card, with how sure it is, from 0 to 1. */
export interface Reading {
  name: string
  confidence: number
  /** The exact printing when the glass also read the card's corner, else null. */
  printing: CardPrinting | null
}

export interface RecognizeResponse {
  /** Best first. Empty when the glass could make out no name at all. */
  readings: Reading[]
}

/**
 * Send one captured frame to the scanner and get back the names it read.
 * Readings are card names, not printings, so the Scan page hands the chosen
 * name to the same printing picker and form the Inscribe flow uses to settle
 * on a folio. A reading that also carries its printing lets the page skip the
 * picker and open the form for that printing. When no engine is fitted or the engine fails the backend
 * answers 503, and an image it cannot decode answers 400, each with a detail
 * the page shows as is.
 */
export async function recognizeCard(
  image: Blob,
  signal?: AbortSignal,
): Promise<RecognizeResponse> {
  return request<RecognizeResponse>('/scanner/recognize', {
    method: 'POST',
    headers: { 'Content-Type': image.type || 'image/jpeg' },
    body: image,
    signal,
  })
}

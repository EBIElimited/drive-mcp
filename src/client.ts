/**
 * Thin HTTP client over the Achi REST API (/v1 and /studio).
 * Translates JSON responses to typed objects; throws on non-2xx.
 */

export interface FilePublic {
  id: string
  type: 'file'
  name: string
  mimeType: string
  sizeBytes: number
  parentFolderId: string | null
  teamId: string | null
  starred: boolean
  trashed: boolean
  hasThumbnail: boolean
  videoCodec: string | null
  createdAt: string
  updatedAt: string
}

export interface FolderPublic {
  id: string
  type: 'folder'
  name: string
  parentFolderId: string | null
  teamId: string | null
  starred: boolean
  trashed: boolean
  createdAt: string
  updatedAt: string
}

export interface ListResponse {
  files: FilePublic[]
  folders: FolderPublic[]
  nextCursor: string | null
}

export interface SearchResponse {
  query: string
  files: FilePublic[]
  folders: FolderPublic[]
  scanned: { files: number; folders: number; cap: number }
  truncated: boolean
}

export interface TeamSummary {
  id: string
  role: string
  name: string
}

export interface MeResponse {
  userId: string
  email: string | null
  authVia: 'api_token' | 'session'
  hasContentAccess: boolean
  apiTokenId: string | null
}

export interface ContentBytes {
  mimeType: string
  bytes: Uint8Array
  size: number
  /** True if the response was truncated by a Range request. */
  partial: boolean
}

/** MCP upload_file (text/base64) hard cap. Larger files: upload_file_from_path. */
export const INLINE_UPLOAD_MAX_BYTES = 8 * 1024 * 1024

const RECEIPT_MAX_BYTES = 25 * 1024 * 1024

/** RequestInit for a JSON body. */
function jsonBody(method: 'POST' | 'PUT' | 'PATCH', body: unknown): RequestInit {
  return { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
}

export class AchiApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'AchiApiError'
  }
}

export class AchiClient {
  constructor(
    private readonly apiUrl: string,
    private readonly token: string,
  ) {
    if (!apiUrl) throw new Error('apiUrl is required')
    if (!token) throw new Error('token is required')
    if (!token.startsWith('achi_pat_')) {
      throw new Error('token must start with "achi_pat_" (create one in Settings → AI)')
    }
  }

  // ── Internals ───────────────────────────────────────────────────────────

  private url(path: string, query?: Record<string, string | number | boolean | null | undefined>): string {
    const u = new URL(this.apiUrl.replace(/\/+$/, '') + path)
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v === null || v === undefined) continue
        u.searchParams.set(k, String(v))
      }
    }
    return u.toString()
  }

  private async request(path: string, init: RequestInit = {}, query?: Record<string, unknown>): Promise<Response> {
    const url = this.url(path, query as Record<string, string | number | boolean | null | undefined>)
    const headers = new Headers(init.headers)
    headers.set('Authorization', `Bearer ${this.token}`)
    if (!headers.has('User-Agent')) headers.set('User-Agent', '@achi/drive-mcp')
    const resp = await fetch(url, { ...init, headers })
    if (!resp.ok) {
      // Try to parse JSON error envelope { error, code, requestId }
      let code = 'HTTP_' + resp.status
      let message = `Achi API ${resp.status} on ${path}`
      try {
        const body = (await resp.json()) as { error?: string; code?: string }
        if (body.code) code = body.code
        if (body.error) message = body.error
      } catch {
        // Non-JSON error body
      }
      throw new AchiApiError(resp.status, code, message)
    }
    return resp
  }

  /** Read a binary response body. `mimeType` overrides the response header. */
  private async bytes(resp: Response, mimeType?: string): Promise<ContentBytes> {
    const bytes = new Uint8Array(await resp.arrayBuffer())
    return {
      mimeType: mimeType || resp.headers.get('content-type')?.split(';')[0]?.trim() || 'application/octet-stream',
      bytes,
      size: bytes.length,
      partial: resp.status === 206,
    }
  }

  private async json<T>(path: string, init: RequestInit = {}, query?: Record<string, unknown>): Promise<T> {
    const resp = await this.request(path, init, query)
    return resp.json() as Promise<T>
  }

  // ── Identity ────────────────────────────────────────────────────────────

  async me(): Promise<MeResponse> {
    return this.json<MeResponse>('/v1/me')
  }

  async teams(): Promise<{ teams: TeamSummary[] }> {
    return this.json<{ teams: TeamSummary[] }>('/v1/teams')
  }

  // ── List + Get ──────────────────────────────────────────────────────────

  async listFiles(opts: {
    parentFolderId?: string | null
    teamId?: string | null
    limit?: number
    cursor?: string
    trashed?: boolean
  } = {}): Promise<ListResponse> {
    return this.json<ListResponse>('/v1/files', {}, {
      parentFolderId: opts.parentFolderId,
      teamId: opts.teamId,
      limit: opts.limit,
      cursor: opts.cursor,
      trashed: opts.trashed ? '1' : undefined,
    })
  }

  async getFile(id: string): Promise<FilePublic> {
    return this.json<FilePublic>(`/v1/files/${encodeURIComponent(id)}`)
  }

  async getFolder(id: string): Promise<FolderPublic> {
    return this.json<FolderPublic>(`/v1/folders/${encodeURIComponent(id)}`)
  }

  async listFolderChildren(id: string, opts: { limit?: number; cursor?: string } = {}): Promise<ListResponse> {
    return this.json<ListResponse>(`/v1/folders/${encodeURIComponent(id)}/children`, {}, opts)
  }

  async search(opts: { q: string; teamId?: string; limit?: number }): Promise<SearchResponse> {
    return this.json<SearchResponse>('/v1/search', {}, opts)
  }

  // ── Content ─────────────────────────────────────────────────────────────

  async readContent(
    id: string,
    opts: { rangeStart?: number; rangeEnd?: number; maxBytes?: number } = {},
  ): Promise<ContentBytes> {
    const headers: Record<string, string> = {}
    let useRange = opts.rangeStart !== undefined || opts.rangeEnd !== undefined || opts.maxBytes !== undefined
    if (useRange) {
      const start = opts.rangeStart ?? 0
      const end =
        opts.rangeEnd ?? (opts.maxBytes !== undefined ? start + opts.maxBytes - 1 : '')
      headers['Range'] = `bytes=${start}-${end}`
    }
    const resp = await this.request(`/v1/files/${encodeURIComponent(id)}/content`, { headers })
    return this.bytes(resp)
  }

  async readThumbnail(id: string): Promise<ContentBytes> {
    const resp = await this.request(`/v1/files/${encodeURIComponent(id)}/thumbnail`)
    return this.bytes(resp, resp.headers.get('content-type') ? undefined : 'image/jpeg')
  }

  // ── Mutations ───────────────────────────────────────────────────────────

  async uploadFile(opts: {
    name: string
    bytes: Uint8Array
    mimeType?: string
    parentFolderId?: string | null
    teamId?: string | null
  }): Promise<FilePublic> {
    if (opts.bytes.byteLength > INLINE_UPLOAD_MAX_BYTES) {
      throw new AchiApiError(
        413,
        'USE_UPLOAD_FILE_FROM_PATH',
        `upload_file is for small text/base64 only (max ${INLINE_UPLOAD_MAX_BYTES} bytes). This payload is ${opts.bytes.byteLength} bytes. Use upload_file_from_path with a local disk path — it PUTs 5 MiB plaintext chunks. Do not base64 a zip.`,
      )
    }
    const headers: Record<string, string> = {
      'Content-Type': opts.mimeType || 'application/octet-stream',
      'Content-Length': String(opts.bytes.byteLength),
    }
    return this.json<FilePublic>(
      '/v1/files',
      { method: 'POST', body: opts.bytes as unknown as ArrayBuffer, headers },
      { name: opts.name, parentFolderId: opts.parentFolderId, teamId: opts.teamId },
    )
  }

  async uploadFileFromPath(opts: {
    path: string
    name?: string
    mimeType?: string
    parentFolderId?: string | null
    teamId?: string | null
  }): Promise<FilePublic> {
    const { open, stat } = await import('node:fs/promises')
    const { basename } = await import('node:path')
    const st = await stat(opts.path)
    if (!st.isFile()) throw new Error(`Not a file: ${opts.path}`)
    const name = (opts.name ?? basename(opts.path)).trim()
    const fh = await open(opts.path, 'r')
    try {
      return await this.uploadFileChunked({
        name,
        sizeBytes: st.size,
        mimeType: opts.mimeType,
        parentFolderId: opts.parentFolderId,
        teamId: opts.teamId,
        readChunk: async (index, chunkSize) => {
          const buf = Buffer.alloc(chunkSize)
          const { bytesRead } = await fh.read(buf, 0, chunkSize, index * chunkSize)
          return new Uint8Array(buf.buffer, buf.byteOffset, bytesRead)
        },
      })
    } finally {
      await fh.close()
    }
  }

  private async uploadFileChunked(opts: {
    name: string
    sizeBytes: number
    mimeType?: string
    parentFolderId?: string | null
    teamId?: string | null
    readChunk: (index: number, chunkSize: number) => Promise<Uint8Array>
  }): Promise<FilePublic> {
    const session = await this.json<{
      uploadId: string
      chunkSize: number
      chunkCount: number
    }>('/v1/files/uploads', jsonBody('POST', {
      name: opts.name,
      sizeBytes: opts.sizeBytes,
      mimeType: opts.mimeType,
      parentFolderId: opts.parentFolderId ?? null,
      teamId: opts.teamId ?? null,
    }))

    const concurrency = Math.min(4, session.chunkCount)
    let next = 0
    const workers = Array.from({ length: concurrency }, async () => {
      while (true) {
        const i = next++
        if (i >= session.chunkCount) return
        const chunk = await opts.readChunk(i, session.chunkSize)
        await this.request(`/v1/files/uploads/${session.uploadId}/chunks/${i}`, {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(chunk.byteLength),
          },
          body: chunk as unknown as ArrayBuffer,
        })
      }
    })
    await Promise.all(workers)

    return this.json<FilePublic>(`/v1/files/uploads/${session.uploadId}/complete`, {
      method: 'POST',
    })
  }

  async patchFile(
    id: string,
    body: { name?: string; starred?: boolean; trashed?: boolean; parentFolderId?: string | null },
  ): Promise<FilePublic> {
    return this.json<FilePublic>(`/v1/files/${encodeURIComponent(id)}`, jsonBody('PATCH', body))
  }

  async deleteFile(id: string, opts: { permanent?: boolean } = {}): Promise<{ ok: boolean; id: string; permanent: boolean }> {
    return this.json(`/v1/files/${encodeURIComponent(id)}`, { method: 'DELETE' }, {
      permanent: opts.permanent ? '1' : undefined,
    })
  }

  async createFolder(body: { name: string; parentFolderId?: string | null; teamId?: string | null }): Promise<FolderPublic> {
    return this.json<FolderPublic>('/v1/folders', jsonBody('POST', body))
  }

  async patchFolder(
    id: string,
    body: { name?: string; starred?: boolean; trashed?: boolean; parentFolderId?: string | null },
  ): Promise<FolderPublic> {
    return this.json<FolderPublic>(`/v1/folders/${encodeURIComponent(id)}`, jsonBody('PATCH', body))
  }

  async deleteFolder(id: string, opts: { permanent?: boolean } = {}): Promise<{ ok: boolean; id: string; permanent: boolean }> {
    return this.json(`/v1/folders/${encodeURIComponent(id)}`, { method: 'DELETE' }, {
      permanent: opts.permanent ? '1' : undefined,
    })
  }

  // ── Properties / Mail / Agent / letters ────────────────────────────────

  /** Market-value worklist + research playbook (instructions). */
  async getValuationWorklist(opts: { teamId?: string; scope?: 'all'; only?: 'due' } = {}) {
    return this.json<{ instructions: string; objects: unknown[]; counts: unknown }>('/v1/properties/valuation', {}, opts)
  }

  async setValuation(kind: 'unit' | 'building', id: string, body: Record<string, unknown>) {
    const base = kind === 'unit' ? '/v1/properties/units/' : '/v1/properties/buildings/'
    return this.json<unknown>(`${base}${encodeURIComponent(id)}/valuation`, jsonBody('PUT', body))
  }

  async listUnits(opts: { teamId?: string; scope?: 'all'; financing?: string; buildingId?: string; kind?: string } = {}) {
    return this.json<{
      scope: string
      teamId: string | null
      financing?: string
      kind?: string
      buildingId?: string | null
      units: unknown[]
      summary?: unknown
    }>(
      '/v1/properties/units',
      {},
      opts,
    )
  }

  async listBuildings(opts: { teamId?: string; scope?: 'all' } = {}) {
    return this.json<{ scope: string; teamId: string | null; buildings: unknown[] }>(
      '/v1/properties/buildings',
      {},
      opts,
    )
  }

  async getBuilding(id: string) {
    return this.json<{ building: unknown }>(`/v1/properties/buildings/${encodeURIComponent(id)}`)
  }

  async createBuilding(body: Record<string, unknown>) {
    return this.json<{ building: unknown }>('/v1/properties/buildings', jsonBody('POST', body))
  }

  async updateBuilding(id: string, body: Record<string, unknown>) {
    return this.json<{ building: unknown }>(`/v1/properties/buildings/${encodeURIComponent(id)}`, jsonBody('PATCH', body))
  }

  async createBuildingSpace(buildingId: string, body: Record<string, unknown>) {
    return this.json<{ space: unknown }>(
      `/v1/properties/buildings/${encodeURIComponent(buildingId)}/spaces`,
      jsonBody('POST', body),
    )
  }

  async listBuildingDocuments(buildingId: string) {
    return this.json<{ buildingId: string; documents: unknown[] }>(
      `/v1/properties/buildings/${encodeURIComponent(buildingId)}/documents`,
    )
  }

  async createBuildingDocument(
    buildingId: string,
    body: {
      title?: string
      category?: string
      documentDate?: string
      notes?: string | null
      fileName?: string
      mimeType?: string
      contentBase64?: string
    },
  ) {
    return this.json<{ document: unknown }>(
      `/v1/properties/buildings/${encodeURIComponent(buildingId)}/documents`,
      jsonBody('POST', body),
    )
  }

  async downloadBuildingDocument(buildingId: string, docId: string): Promise<ContentBytes> {
    const resp = await this.request(
      `/v1/properties/buildings/${encodeURIComponent(buildingId)}/documents/${encodeURIComponent(docId)}/download`,
    )
    return this.bytes(resp)
  }

  async updateBuildingSpace(spaceId: string, body: Record<string, unknown>) {
    return this.json<{ space: unknown }>(`/v1/properties/spaces/${encodeURIComponent(spaceId)}`, jsonBody('PATCH', body))
  }

  async deleteBuildingSpace(spaceId: string) {
    return this.json<{ ok: boolean; id: string }>(`/v1/properties/spaces/${encodeURIComponent(spaceId)}`, {
      method: 'DELETE',
    })
  }

  async getUnit(id: string) {
    return this.json<{ unit: unknown }>(`/v1/properties/units/${encodeURIComponent(id)}`)
  }

  async getUnitFinancing(id: string) {
    return this.json<unknown>(`/v1/properties/units/${encodeURIComponent(id)}/financing`)
  }

  async applyFinancingSuggestion(unitId: string, key: string) {
    return this.json<unknown>(
      `/v1/properties/units/${encodeURIComponent(unitId)}/financing/suggestions/${encodeURIComponent(key)}/apply`,
      { method: 'POST' },
    )
  }

  async dismissFinancingSuggestion(unitId: string, key: string) {
    return this.json<unknown>(
      `/v1/properties/units/${encodeURIComponent(unitId)}/financing/suggestions/${encodeURIComponent(key)}/dismiss`,
      { method: 'POST' },
    )
  }

  async extractLoanFromDocs(unitId: string, body: { force?: boolean; dryRun?: boolean } = {}) {
    return this.json<unknown>(`/v1/properties/units/${encodeURIComponent(unitId)}/loan-from-docs`, jsonBody('POST', body))
  }

  async listUnitLoans(unitId: string) {
    return this.json<{ loans: unknown[] }>(`/v1/properties/units/${encodeURIComponent(unitId)}/loans`)
  }

  async createUnitLoan(unitId: string, body: Record<string, unknown>) {
    return this.json<{ loan: unknown }>(`/v1/properties/units/${encodeURIComponent(unitId)}/loans`, jsonBody('POST', body))
  }

  async updateUnit(id: string, body: Record<string, unknown>) {
    return this.json<{ unit: unknown; changedFields: string[]; version: unknown }>(
      `/v1/properties/units/${encodeURIComponent(id)}`,
      jsonBody('PATCH', body),
    )
  }

  async listUnitVersions(unitId: string, opts: { limit?: number } = {}) {
    return this.json<{ unitId: string; unitName: string; versions: unknown[] }>(
      `/v1/properties/units/${encodeURIComponent(unitId)}/versions`,
      {},
      opts.limit != null ? { limit: String(opts.limit) } : {},
    )
  }

  async restoreUnit(unitId: string, versionId: string) {
    return this.json<{ unit: unknown; restoredFrom: unknown; version: unknown }>(
      `/v1/properties/units/${encodeURIComponent(unitId)}/versions/${encodeURIComponent(versionId)}/restore`,
      { method: 'POST' },
    )
  }

  async listUnitDocuments(unitId: string) {
    return this.json<{ unitId: string; documents: unknown[] }>(
      `/v1/properties/units/${encodeURIComponent(unitId)}/documents`,
    )
  }

  async createUnitDocument(
    unitId: string,
    body: {
      title?: string
      category?: string
      documentDate?: string
      notes?: string | null
      fileName?: string
      mimeType?: string
      contentBase64?: string
      driveFileId?: string
      source?: string
      occupancyId?: string
      periodFrom?: string
      periodTo?: string
      year?: number
      effectiveOn?: string
      rentEurosAfter?: number | null
      isCurrentLease?: boolean
      supersedesDocumentId?: string | null
    },
  ) {
    return this.json<{ document: unknown }>(
      `/v1/properties/units/${encodeURIComponent(unitId)}/documents`,
      jsonBody('POST', body),
    )
  }

  async updateUnitDocument(
    unitId: string,
    docId: string,
    body: {
      title?: string
      documentDate?: string
      date?: string
      notes?: string | null
      category?: string
      effectiveOn?: string | null
      rentEurosAfter?: number | null
      isCurrentLease?: boolean
      supersedesDocumentId?: string | null
    },
  ) {
    return this.json<{ document: unknown }>(
      `/v1/properties/units/${encodeURIComponent(unitId)}/documents/${encodeURIComponent(docId)}`,
      jsonBody('PATCH', body),
    )
  }

  async createProofOfRevenue(body: {
    teamId?: string
    buildingId?: string | null
    unitIds?: string[] | null
    asOf?: string
    writtenOnly?: boolean
    includeVacant?: boolean
    dryRun?: boolean
    password?: string
    pdfOnly?: boolean
    includeFinancing?: boolean
    includeTenants?: boolean
    includeMarket?: boolean
  }) {
    return this.json<{
      packId: string | null
      pdfUrl: string | null
      zipUrl: string | null
      expiresAt: string | null
      summary: unknown
      rows: unknown[]
      dryRun: boolean
    }>('/v1/properties/proof-of-revenue', jsonBody('POST', body))
  }

  async downloadUnitDocument(unitId: string, docId: string): Promise<ContentBytes> {
    const resp = await this.request(
      `/v1/properties/units/${encodeURIComponent(unitId)}/documents/${encodeURIComponent(docId)}/download`,
    )
    return this.bytes(resp)
  }

  async listUnitPayments(unitId: string, opts: { from?: string; to?: string } = {}) {
    return this.json(`/v1/properties/units/${encodeURIComponent(unitId)}/payments`, {}, opts)
  }

  async landlordProfile(opts: { teamId?: string } = {}) {
    return this.json('/v1/properties/landlord-profile', {}, opts)
  }

  /** Properties app: rent bank ledger (Kontoauszug) of a team space. Not the Financials books. */
  async listPropertiesBankTransactions(opts: { teamId: string; from?: string; to?: string }) {
    return this.json('/v1/properties/bank', {}, opts)
  }

  async listMailAccounts(opts: { teamId?: string } = {}) {
    return this.json('/v1/mail/accounts', {}, opts)
  }

  async searchMail(opts: {
    teamId?: string
    accountId?: string
    q?: string
    mailbox?: string
    from?: string
    unread?: boolean
    flagged?: boolean
    hasAttachments?: boolean
    since?: string
    until?: string
    before?: string
    limit?: number
  }) {
    const { unread, flagged, hasAttachments, ...rest } = opts
    return this.json('/v1/mail/messages', {}, {
      ...rest,
      unread: unread ? 1 : undefined,
      flagged: flagged ? 1 : undefined,
      hasAttachments: hasAttachments ? 1 : undefined,
    })
  }

  async readMailThread(id: string) {
    return this.json(`/v1/mail/messages/${encodeURIComponent(id)}/thread`)
  }

  async readMailAttachment(id: string): Promise<ContentBytes & { filename: string | null }> {
    const resp = await this.request(`/v1/mail/attachments/${encodeURIComponent(id)}`)
    const disposition = resp.headers.get('content-disposition') || ''
    const star = /filename\*=UTF-8''([^;]+)/i.exec(disposition)
    const plain = /filename="([^"]+)"/i.exec(disposition)
    return { ...(await this.bytes(resp)), filename: star ? decodeURIComponent(star[1]!) : plain?.[1] ?? null }
  }

  async readMail(id: string) {
    return this.json(`/v1/mail/messages/${encodeURIComponent(id)}`)
  }

  async listMailLabels(opts: { teamId?: string } = {}) {
    return this.json('/v1/mail/labels', {}, opts)
  }

  async createMailLabel(body: Record<string, unknown>) {
    return this.json('/v1/mail/labels', jsonBody('POST', body))
  }

  async manageMail(body: Record<string, unknown>) {
    return this.json('/v1/mail/messages/manage', jsonBody('POST', body))
  }

  async createMailDraft(body: Record<string, unknown>) {
    return this.json('/v1/mail/drafts', jsonBody('POST', body))
  }

  async readMailDraft(id: string) {
    return this.json(`/v1/mail/drafts/${encodeURIComponent(id)}`)
  }

  async updateMailDraft(id: string, body: Record<string, unknown>) {
    return this.json(`/v1/mail/drafts/${encodeURIComponent(id)}`, jsonBody('PATCH', body))
  }

  async deleteMailDraft(id: string) {
    return this.json(`/v1/mail/drafts/${encodeURIComponent(id)}`, { method: 'DELETE' })
  }

  async sendMailDraft(id: string) {
    return this.json(`/v1/mail/drafts/${encodeURIComponent(id)}/send`, { method: 'POST' })
  }

  async listAgentNotes(opts: { teamId?: string } = {}) {
    return this.json('/v1/agent/notes', {}, opts)
  }

  async listGitFolders(opts: { teamId?: string } = {}) {
    return this.json('/v1/git-folders', {}, opts)
  }

  async listSkills(opts: { teamId?: string } = {}) {
    return this.json('/v1/skills', {}, opts)
  }

  async getSkill(name: string, opts: { teamId?: string } = {}) {
    return this.json(`/v1/skills/${encodeURIComponent(name)}`, {}, opts)
  }

  async createNkLetter(body: Record<string, unknown>): Promise<ContentBytes & { documentId?: string; settlementId?: string }> {
    const resp = await this.request('/v1/letters/nk', jsonBody('POST', body))
    return {
      ...(await this.bytes(resp, 'application/pdf')),
      documentId: resp.headers.get('x-achi-document-id') || undefined,
      settlementId: resp.headers.get('x-achi-nk-settlement-id') || undefined,
    }
  }

  async listPropertyVisits(opts: { teamId?: string; year?: number } = {}) {
    return this.json(
      '/v1/properties/visits',
      {},
      {
        teamId: opts.teamId,
        year: opts.year != null ? String(opts.year) : undefined,
      },
    )
  }

  async createPropertyVisit(body: Record<string, unknown>) {
    return this.json('/v1/properties/visits', jsonBody('POST', body))
  }

  async updatePropertyVisit(id: string, body: Record<string, unknown>) {
    return this.json(`/v1/properties/visits/${encodeURIComponent(id)}`, jsonBody('PATCH', body))
  }

  async listNkSettlements(unitId: string, opts: { year?: number } = {}) {
    return this.json(
      `/v1/properties/units/${encodeURIComponent(unitId)}/nk`,
      {},
      opts.year != null ? { year: String(opts.year) } : {},
    )
  }

  async updateNkSettlement(unitId: string, nkId: string, body: Record<string, unknown>) {
    return this.json(
      `/v1/properties/units/${encodeURIComponent(unitId)}/nk/${encodeURIComponent(nkId)}`,
      jsonBody('PATCH', body),
    )
  }

  async listCrmBoards(opts: { teamId?: string } = {}) {
    return this.json('/v1/crm/boards', {}, opts)
  }

  async createCrmBoard(body: Record<string, unknown>) {
    return this.json('/v1/crm/boards', jsonBody('POST', body))
  }

  async listCrmRecords(opts: { boardId: string; q?: string }) {
    return this.json('/v1/crm/records', {}, opts)
  }

  async createCrmRecord(body: Record<string, unknown>) {
    return this.json('/v1/crm/records', jsonBody('POST', body))
  }

  async updateCrmRecord(id: string, body: Record<string, unknown>) {
    return this.json(`/v1/crm/records/${encodeURIComponent(id)}`, jsonBody('PATCH', body))
  }

  async refreshCrmXProfile(id: string) {
    return this.json(`/v1/crm/records/${encodeURIComponent(id)}/refresh-x`, jsonBody('POST', {}))
  }

  async getCrmStats(boardId: string) {
    return this.json('/v1/crm/stats', {}, { boardId })
  }

  async listCrmRecordVersions(id: string) {
    return this.json(`/v1/crm/records/${encodeURIComponent(id)}/versions`)
  }

  async restoreCrmRecord(id: string, versionId: string) {
    return this.json(
      `/v1/crm/records/${encodeURIComponent(id)}/versions/${encodeURIComponent(versionId)}/restore`,
      jsonBody('POST', {}),
    )
  }

  // ── Tasks ───────────────────────────────────────────────────────────────

  /** Tasks across spaces, plus lists, spaces with members and open Properties to-dos. */
  async listTasks(opts: { space?: string; status?: string; listId?: string; assignee?: string; limit?: number } = {}) {
    return this.json('/v1/tasks', {}, opts)
  }

  async createTask(body: Record<string, unknown>) {
    return this.json('/v1/tasks', jsonBody('POST', body))
  }

  async updateTask(taskId: string, body: Record<string, unknown>) {
    return this.json(`/v1/tasks/${encodeURIComponent(taskId)}`, jsonBody('PATCH', body))
  }

  async deleteTask(taskId: string) {
    return this.json(`/v1/tasks/${encodeURIComponent(taskId)}`, { method: 'DELETE' })
  }

  async createTaskList(body: { title: string; spaceId?: string | null; color?: string }) {
    return this.json('/v1/tasks/lists', jsonBody('POST', body))
  }

  async updateTaskList(listId: string, body: { title?: string; color?: string; archived?: boolean }) {
    return this.json(`/v1/tasks/lists/${encodeURIComponent(listId)}`, jsonBody('PATCH', body))
  }

  // ── Contracts ───────────────────────────────────────────────────────────

  async contractAccess() {
    return this.json('/v1/contracts/access')
  }

  async listContractStudios(teamId: string) {
    return this.json('/v1/contracts/studios', {}, { teamId })
  }

  async listContractTemplates(teamId: string) {
    return this.json('/v1/contracts/templates', {}, { teamId })
  }

  async getContractTemplateVersion(versionId: string) {
    return this.json(`/v1/contracts/template-versions/${encodeURIComponent(versionId)}`)
  }

  async listContracts(opts: { teamId: string; studioId?: string; status?: string; q?: string }) {
    return this.json('/v1/contracts', {}, opts)
  }

  async listWaitingContracts(opts: { teamId?: string } = {}) {
    return this.json('/v1/contracts/waiting', {}, opts)
  }

  async getContract(id: string) {
    return this.json(`/v1/contracts/${encodeURIComponent(id)}`)
  }

  async getContractAudit(id: string) {
    return this.json(`/v1/contracts/${encodeURIComponent(id)}/audit`)
  }

  async createContract(body: Record<string, unknown>) {
    return this.json('/v1/contracts', jsonBody('POST', body))
  }

  async contractAction(id: string, action: 'send' | 'resend' | 'renew' | 'void' | 'return', body: Record<string, unknown> = {}) {
    return this.json(`/v1/contracts/${encodeURIComponent(id)}/${action}`, jsonBody('POST', body))
  }

  async updateContract(id: string, body: { reminders?: boolean; privateNote?: string; displayName?: string }) {
    return this.json(`/v1/contracts/${encodeURIComponent(id)}`, jsonBody('PATCH', body))
  }

  // ── Studio ──────────────────────────────────────────────────────────────

  /** {projects:[…]} when the user has several productions, else {project, documents, mediaRefs}. */
  async listStudioProjects(opts: { projectId?: string } = {}) {
    return this.json('/studio/project', {}, opts)
  }

  async getStudioScene(sceneId: string, opts: { projectId?: string } = {}) {
    return this.json(`/studio/scenes/${encodeURIComponent(sceneId)}`, {}, opts)
  }

  async getStudioDocument(documentId: string) {
    return this.json(`/studio/documents/${encodeURIComponent(documentId)}`)
  }

  async updateStudioDocument(
    documentId: string,
    body: {
      expectedUpdatedAt: string
      reason: string
      title?: string
      payload?: Record<string, unknown>
      sceneBase?: Record<string, string>
    },
  ) {
    return this.json(`/studio/documents/${encodeURIComponent(documentId)}`, jsonBody('PATCH', body))
  }

  async listStudioVersions(documentId: string) {
    return this.json('/studio/versions', {}, { documentId })
  }

  /** Downscaled JPEG of an image file (used to look at Studio renders). */
  async readFilePreview(id: string, opts: { maxWidth?: number } = {}): Promise<ContentBytes> {
    const resp = await this.request(`/v1/files/${encodeURIComponent(id)}/preview`, {}, opts)
    return this.bytes(resp, resp.headers.get('content-type') ? undefined : 'image/jpeg')
  }

  // ── Financials ──────────────────────────────────────────────────────────

  // ── Asset Library ───────────────────────────────────────────────────────

  /** Search bought music, SFX and 3D assets: main results plus close matches. */
  async searchLibrary(opts: {
    q: string
    kind?: string
    ext?: string
    pack?: string
    loop?: boolean
    minBpm?: number
    maxBpm?: number
    limit?: number
    offset?: number
    relatedLimit?: number
  }) {
    return this.json('/v1/library/search', {}, { ...opts, loop: opts.loop ? '1' : undefined })
  }

  async listLibraryPacks() {
    return this.json('/v1/library/packs')
  }

  async getLibraryAsset(id: string) {
    return this.json(`/v1/library/assets/${encodeURIComponent(id)}`)
  }

  /** One asset's bytes, pulled out of its pack zip by the server. */
  async downloadLibraryAsset(id: string): Promise<ContentBytes> {
    return this.bytes(await this.request(`/v1/library/assets/${encodeURIComponent(id)}/content`))
  }

  async getFinancialsBook(opts: { teamId?: string } = {}) {
    return this.json('/v1/financials/book', {}, opts)
  }

  /** Financials app: bank lines of the space's books. Not the Properties rent ledger. */
  async listBookTransactions(opts: { teamId?: string; state?: string; missingReceipt?: boolean } = {}) {
    return this.json('/v1/financials/transactions', {}, {
      teamId: opts.teamId,
      state: opts.state,
      missingReceipt: opts.missingReceipt ? 1 : undefined,
    })
  }

  async importBankCsv(bankId: string, body: { csv: string; dryRun?: boolean; teamId?: string }) {
    return this.json(`/v1/financials/banks/${encodeURIComponent(bankId)}/import`, jsonBody('POST', body), { teamId: body.teamId })
  }

  async categorizeTransaction(id: string, body: { teamId?: string } & Record<string, unknown>) {
    return this.json(`/v1/financials/transactions/${encodeURIComponent(id)}/categorize`, jsonBody('POST', body), { teamId: body.teamId })
  }

  async excludeTransaction(id: string, opts: { teamId?: string } = {}) {
    return this.json(`/v1/financials/transactions/${encodeURIComponent(id)}/exclude`, jsonBody('POST', {}), { teamId: opts.teamId })
  }

  async setTransactionRate(id: string, body: { rate: string; teamId?: string }) {
    return this.json(`/v1/financials/transactions/${encodeURIComponent(id)}/rate`, jsonBody('POST', { rate: body.rate }), { teamId: body.teamId })
  }

  /** Read a receipt from disk and upload it; the server hashes it and stores it once per book. */
  async uploadReceipt(opts: {
    path: string
    filename?: string
    mimeType?: string
    transactionId?: string
    amount?: string
    currency?: string
    date?: string
    vendor?: string
    autoMatch?: boolean
    teamId?: string
  }) {
    const { readFile, stat } = await import('node:fs/promises')
    const { basename } = await import('node:path')
    const info = await stat(opts.path)
    if (info.size > RECEIPT_MAX_BYTES) {
      throw new AchiApiError(413, 'FILE_TOO_LARGE', `Receipts are limited to 25 MB (${opts.path} is ${info.size} bytes)`)
    }
    const bytes = await readFile(opts.path)
    return this.json('/v1/financials/documents', jsonBody('POST', {
      filename: (opts.filename ?? basename(opts.path)).trim(),
      contentBase64: bytes.toString('base64'),
      mimeType: opts.mimeType,
      transactionId: opts.transactionId,
      amount: opts.amount,
      currency: opts.currency,
      date: opts.date,
      vendor: opts.vendor,
      autoMatch: opts.autoMatch,
    }), { teamId: opts.teamId })
  }

  async attachReceipt(transactionId: string, documentId: string, opts: { teamId?: string } = {}) {
    return this.json(`/v1/financials/transactions/${encodeURIComponent(transactionId)}/attach`, jsonBody('POST', { documentId }), { teamId: opts.teamId })
  }

  async detachReceipt(transactionId: string, documentId: string, opts: { teamId?: string } = {}) {
    return this.json(
      `/v1/financials/transactions/${encodeURIComponent(transactionId)}/documents/${encodeURIComponent(documentId)}`,
      { method: 'DELETE' },
      { teamId: opts.teamId },
    )
  }

  async listReceipts(opts: { teamId?: string; transactionId?: string } = {}) {
    return this.json('/v1/financials/documents', {}, opts)
  }

  async findReceiptMatches(opts: { amount: string; currency?: string; date?: string; vendor?: string; teamId?: string }) {
    return this.json('/v1/financials/documents/matches', {}, opts)
  }

  async findTransferMatches(id: string, opts: { teamId?: string } = {}) {
    return this.json(`/v1/financials/transactions/${encodeURIComponent(id)}/transfer-candidates`, {}, opts)
  }

  async postTransfer(id: string, body: { counterTransactionId: string; dryRun?: boolean; teamId?: string }) {
    return this.json(`/v1/financials/transactions/${encodeURIComponent(id)}/transfer`, jsonBody('POST', body), { teamId: body.teamId })
  }

  async unpostTransaction(id: string, body: { memo?: string; occurredOn?: string; teamId?: string } = {}) {
    return this.json(`/v1/financials/transactions/${encodeURIComponent(id)}/unpost`, jsonBody('POST', body), { teamId: body.teamId })
  }

  async reverseJournal(id: string, body: { memo?: string; occurredOn?: string; teamId?: string } = {}) {
    return this.json(`/v1/financials/journals/${encodeURIComponent(id)}/reverse`, jsonBody('POST', body), { teamId: body.teamId })
  }

  async postJournal(body: {
    occurredOn: string
    memo: string
    kind?: 'manual' | 'opening'
    lines: Array<{ accountCode: string; debit?: string; credit?: string; nativeAmount?: string }>
    dryRun?: boolean
    teamId?: string
  }) {
    return this.json('/v1/financials/journals', jsonBody('POST', body), { teamId: body.teamId })
  }

  async listJournals(opts: { from?: string; to?: string; accountCode?: string; limit?: number; teamId?: string } = {}) {
    return this.json('/v1/financials/journals', {}, opts)
  }

  async getTrialBalance(opts: { asOf?: string; teamId?: string } = {}) {
    return this.json('/v1/financials/reports/trial-balance', {}, opts)
  }

  async getReportPnl(opts: { teamId?: string; from?: string; to?: string; department?: string } = {}) {
    return this.json('/v1/financials/reports/pnl', {}, opts)
  }

  async getPnlByDepartment(opts: { teamId?: string; from?: string; to?: string } = {}) {
    return this.json('/v1/financials/reports/pnl-by-department', {}, opts)
  }

  async listDepartments(opts: { teamId?: string } = {}) {
    return this.json('/v1/financials/departments', {}, opts)
  }

  async createDepartment(body: { code: string; name: string; teamId?: string }) {
    return this.json('/v1/financials/departments', jsonBody('POST', { code: body.code, name: body.name }), { teamId: body.teamId })
  }

  async setTransactionDepartment(id: string, body: { departmentCode: string | null; teamId?: string }) {
    return this.json(
      `/v1/financials/transactions/${encodeURIComponent(id)}/department`,
      jsonBody('POST', { departmentCode: body.departmentCode }),
      { teamId: body.teamId },
    )
  }

  async getReportBs(opts: { teamId?: string; asOf?: string } = {}) {
    return this.json('/v1/financials/reports/bs', {}, opts)
  }

  async getReportCash(opts: { teamId?: string; asOf?: string } = {}) {
    return this.json('/v1/financials/reports/cash', {}, opts)
  }
}

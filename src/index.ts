/**
 * Persistent cross-session memory plugin: `ctx.memory` plus the
 * `memory_write`/`memory_list`/`memory_search`/`memory_forget` tools and a
 * bounded `app:memory` prompt section. Facts the model saves are stored
 * durably per workspace (the owning session's `cwd`) on the harness
 * storage-domain seam, so a later session in the same workspace starts with
 * them. Works standalone — no harness core changes required.
 * @module @guntur-d/dsh-memory
 */

import { randomUUID } from 'node:crypto'
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { KvTable } from '@deepseek-ai/dsh-storage-domain'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { memoryDomainSpec, type MemoryRecord } from './domain.ts'
import { MemoryId, type MemoryEntry, type MemoryEntryInput } from './types.ts'

export { memoryDomainSpec, memoryEntrySchema, type MemoryRecord } from './domain.ts'
export { MemoryId, type MemoryEntry, type MemoryEntryInput, type MemoryImportance } from './types.ts'

/** Stable Cordis plugin name. */
export const name = 'dsh-memory'

/** Services required before the store and tools can register. */
export const inject = ['storageDomain', 'tools', 'systemPrompt']

/** Default bound on entries per workspace; the oldest are evicted past it. */
const DEFAULT_MAX_ENTRIES_PER_WORKSPACE = 500
/** Default bound on one memory's text length. */
const DEFAULT_MAX_TEXT_CHARS = 2000
/** Default memories rendered into the prompt section. */
const DEFAULT_MAX_CONTEXT_ENTRIES = 8
/** Default memories one list/search call returns. */
const DEFAULT_MAX_LIST_ENTRIES = 50

/** Plugin config: the store's capacity bounds and presentation limits. */
export interface Config {
  /** Maximum stored entries per workspace; the oldest are evicted past it. */
  maxEntriesPerWorkspace: number
  /** Maximum UTF-16 code units of one memory's text; longer saves are refused. */
  maxTextChars: number
  /** Maximum memories rendered into the `app:memory` prompt section. */
  maxContextEntries: number
  /** Maximum memories one `memory_list`/`memory_search` call returns. */
  maxListEntries: number
}

/** Schemastery configuration for the memory plugin. */
export const Config: z<Config> = z.object({
  maxEntriesPerWorkspace: z.number().step(1).min(1).default(DEFAULT_MAX_ENTRIES_PER_WORKSPACE),
  maxTextChars: z.number().step(1).min(1).default(DEFAULT_MAX_TEXT_CHARS),
  maxContextEntries: z.number().step(1).min(1).default(DEFAULT_MAX_CONTEXT_ENTRIES),
  maxListEntries: z.number().step(1).min(1).default(DEFAULT_MAX_LIST_ENTRIES),
})

/** Workspace key for a session without a working directory: one shared scope. */
const ANONYMOUS_WORKSPACE = '<no-cwd>'

/** Derive the memory scope key from the owning session's working directory. */
function workspaceOf(agent: Agent): string {
  return agent.session.header.cwd ?? ANONYMOUS_WORKSPACE
}

/** Brand the plain stored record fields at the store boundary. */
function toEntry(record: MemoryRecord): MemoryEntry {
  return {
    id: MemoryId(record.id),
    workspace: record.workspace,
    text: record.text,
    tags: record.tags,
    importance: record.importance,
    seq: record.seq,
    createdAt: record.createdAt,
    sourceSession: record.sourceSession,
  }
}

/** Normalize the model-supplied tags: trim, lowercase, dedupe, drop empties. */
function normalizeTags(tags: readonly string[] | undefined): string[] {
  return [...new Set((tags ?? []).map(tag => tag.trim().toLowerCase()).filter(tag => tag !== ''))]
}

/** JSON schema of one memory entry, shared by the tool output contracts. */
const ENTRY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    workspace: { type: 'string', required: true },
    text: { type: 'string', required: true },
    tags: { type: 'array', required: true, items: { type: 'string' } },
    importance: { type: 'string', required: true, enum: ['low', 'medium', 'high'] },
    seq: { type: 'integer', required: true },
    createdAt: { type: 'integer', required: true },
    sourceSession: { type: 'string', required: true },
  },
} satisfies import('@deepseek-ai/dsh-tools').ValueSchemaSpec

/** The model-facing write description: WHEN saving is appropriate. */
const WRITE_DESCRIPTION = 'Save one important fact about the user, the project, or the environment '
  + 'that should be remembered ACROSS sessions in this workspace. Use it when the user states a durable '
  + 'preference, you learn a non-obvious project fact, or an earlier session\'s context would save future '
  + 'work. Keep each memory short and self-contained (one fact per call). Do NOT save transient details '
  + 'like current task state, file contents, or error messages — those belong in the conversation or todos.'

/**
 * The persistent-memory service. Reads are synchronous from the domain's
 * authoritative in-memory state; saves and forgets await durability on the
 * routed storage backend.
 */
export class MemoryService extends Service {
  private readonly table: KvTable<string, MemoryRecord>
  private readonly counters: KvTable<string, { seq: number }>
  private readonly maxEntriesPerWorkspace: number
  private readonly maxTextChars: number

  constructor(
    ctx: Context,
    domain: import('@deepseek-ai/dsh-storage-domain').Domain<typeof memoryDomainSpec>,
    config: Config,
  ) {
    super(ctx, 'memory')
    this.table = domain.table('entries')
    this.counters = domain.table('counters')
    this.maxEntriesPerWorkspace = config.maxEntriesPerWorkspace
    this.maxTextChars = config.maxTextChars
  }

  /**
   * Remember one fact in the caller's workspace. The entry is durable before
   * the promise resolves; past the per-workspace cap the oldest entries are
   * evicted.
   * @param agent - the live agent whose session scope owns the memory.
   * @param input - the fact to remember.
   * @returns the durable entry.
   */
  async save(agent: Agent, input: MemoryEntryInput): Promise<MemoryEntry> {
    const text = input.text.trim()
    if (text === '') throw new Error('memory.save: text must be a non-empty string')
    if (text.length > this.maxTextChars) {
      throw new Error(`memory.save: text exceeds the ${String(this.maxTextChars)} character cap`)
    }
    const seq = await this.counters.update('save-seq', current => ({ seq: current.seq + 1 }))
    const entry: MemoryEntry = {
      id: MemoryId(randomUUID()),
      workspace: workspaceOf(agent),
      text,
      tags: normalizeTags(input.tags),
      importance: input.importance ?? 'medium',
      seq: seq.seq,
      createdAt: Date.now(),
      sourceSession: agent.session.id,
    }
    await this.table.put(entry.id, {
      id: entry.id,
      workspace: entry.workspace,
      text: entry.text,
      tags: [...entry.tags],
      importance: entry.importance,
      seq: entry.seq,
      createdAt: entry.createdAt,
      sourceSession: entry.sourceSession,
    })
    await this.evictOldest(workspaceOf(agent))
    return entry
  }

  /**
   * The caller's workspace memories, newest first.
   * @param agent - the live agent whose session scope owns the memory.
   * @param options - optional `limit` on the returned count.
   * @returns the matching entries, newest first.
   */
  list(agent: Agent, options?: { limit?: number }): readonly MemoryEntry[] {
    const workspace = workspaceOf(agent)
    return this.scanWorkspace(workspace)
      .slice(0, options?.limit)
      .map(record => toEntry(record))
  }

  /**
   * Case-insensitive substring search over the caller's workspace memories'
   * text and tags, newest first.
   * @param agent - the live agent whose session scope owns the memory.
   * @param query - the search text; an empty query matches nothing.
   * @returns the matching entries, newest first.
   */
  search(agent: Agent, query: string): readonly MemoryEntry[] {
    const needle = query.trim().toLowerCase()
    if (needle === '') return []
    const workspace = workspaceOf(agent)
    return this.scanWorkspace(workspace)
      .filter(record => record.text.toLowerCase().includes(needle)
        || record.tags.some(tag => tag.includes(needle)))
      .map(record => toEntry(record))
  }

  /**
   * Forget one memory in the caller's workspace. A memory belonging to
   * another workspace is refused (the model can only cite ids it was shown).
   * @param agent - the live agent whose session scope owns the memory.
   * @param id - the memory to remove.
   * @returns true when the memory existed and was removed.
   */
  async forget(agent: Agent, id: MemoryId): Promise<boolean> {
    const record = this.table.get(id)
    if (record === undefined) return false
    if (record.workspace !== workspaceOf(agent)) {
      throw new Error('memory.forget: the entry belongs to another workspace')
    }
    return this.table.delete(id)
  }

  /** The caller's workspace records, newest first. */
  private scanWorkspace(workspace: string): MemoryRecord[] {
    const records: MemoryRecord[] = []
    for (const [, record] of this.table.entries()) {
      if (record.workspace === workspace) records.push(record)
    }
    return records.sort((left, right) => right.seq - left.seq)
  }

  /** Evict the oldest workspace records past the per-workspace cap. */
  private async evictOldest(workspace: string): Promise<void> {
    const excess = this.scanWorkspace(workspace).length - this.maxEntriesPerWorkspace
    if (excess <= 0) return
    const victims = this.scanWorkspace(workspace).slice(-excess)
    for (const victim of victims) await this.table.delete(victim.id)
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    memory: MemoryService
  }
}

/** Require the owning agent session every memory tool needs. */
function requireAgent(exec: { agent?: Agent }): Agent {
  if (exec.agent === undefined) throw new Error('memory tools require an owning agent session')
  return exec.agent
}

/** The generic call card every memory tool presents. */
function memoryCallView(title: string): (args: unknown) => import('@deepseek-ai/dsh-tools').ToolCallView {
  return args => ({ card: 'generic', title, kind: 'other', rawInput: args })
}

/** A memory entry with a mutable tags copy, as the wire contract declares it. */
type WireEntry = MemoryEntry & { tags: string[] }

/** Owned mutable copy of one entry for the tool's wire contract. */
function wireEntry(entry: MemoryEntry): WireEntry {
  return { ...entry, tags: [...entry.tags] }
}

/** Owned mutable copies of a readonly snapshot for the tool's wire contract. */
function wireEntries(entries: readonly MemoryEntry[]): WireEntry[] {
  return entries.map(wireEntry)
}

/** Render the model-facing result text of list/search, including entry ids for forget. */
function renderEntries(entries: readonly { id: string; text: string; importance: string }[]): string {
  if (entries.length === 0) return 'No saved memories.'
  const lines = entries.map((entry, index) =>
    `${String(index + 1)}. [${entry.importance}] ${entry.text} (id: ${entry.id})`)
  return `${String(entries.length)} saved memory/memories:\n${lines.join('\n')}`
}

/** Render the injected prompt section from the bounded recent entries. */
function renderMemorySection(entries: readonly MemoryEntry[]): string {
  if (entries.length === 0) return ''
  const lines = entries.map(entry => `- [${entry.importance}] ${entry.text}`)
  return 'Persistent memories from earlier sessions in this workspace (most recent first; '
    + 'use memory_search or memory_list for details):\n' + lines.join('\n')
}

/**
 * Mount the memory store, tools, and prompt section.
 * @param ctx - registrant context carrying the storage domain, tool registry, and prompt registry.
 * @param config - deployment bounds.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const domain = await ctx.storageDomain.open(memoryDomainSpec)
  ctx.effect(() => () => domain.close(), 'memory.domainClose')
  if (domain.table('counters').get('save-seq') === undefined) {
    await domain.table('counters').put('save-seq', { seq: 0 })
  }
  const memory = new MemoryService(ctx, domain, config)
  ctx.provide('memory', memory)

  ctx.tools.register(defineTool({
    name: 'memory_write',
    description: WRITE_DESCRIPTION,
    parameters: {
      text: { type: 'string', required: true, description: 'The fact to remember, short and self-contained.' },
      tags: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional lowercase keywords for later search.',
      },
      importance: {
        type: 'string',
        enum: ['low', 'medium', 'high'],
        description: 'How important this memory is for future sessions; default medium.',
      },
    },
    output: {
      schema: ENTRY_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: `Saved memory: ${value.text}` }],
    },
    async execute(args, exec) {
      const agent = requireAgent(exec)
      const entry = await memory.save(agent, {
        text: args.text,
        ...args.tags !== undefined && { tags: args.tags },
        ...args.importance !== undefined && { importance: args.importance },
      })
      return wireEntry(entry)
    },
    presentCall: memoryCallView('Save persistent memory'),
  }))

  ctx.tools.register(defineTool({
    name: 'memory_list',
    description: 'List the saved persistent memories for this workspace, newest first.',
    parameters: {
      limit: {
        type: 'integer',
        description: 'Maximum memories to return; deployment default when omitted.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { entries: { type: 'array', required: true, items: ENTRY_SCHEMA } },
      },
      render: (_args, value) => [{ type: 'text', text: renderEntries(value.entries) }],
    },
    execute(args, exec) {
      const agent = requireAgent(exec)
      return Promise.resolve({
        entries: wireEntries(memory.list(agent, { limit: args.limit ?? config.maxListEntries })),
      })
    },
    presentCall: memoryCallView('List persistent memories'),
  }))

  ctx.tools.register(defineTool({
    name: 'memory_search',
    description: 'Search the saved persistent memories for this workspace by keyword, newest first.',
    parameters: {
      query: { type: 'string', required: true, description: 'The keyword or phrase to match against memory text and tags.' },
      limit: {
        type: 'integer',
        description: 'Maximum memories to return; deployment default when omitted.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { entries: { type: 'array', required: true, items: ENTRY_SCHEMA } },
      },
      render: (_args, value) => [{ type: 'text', text: renderEntries(value.entries) }],
    },
    execute(args, exec) {
      const agent = requireAgent(exec)
      const entries = memory.search(agent, args.query)
      return Promise.resolve({
        entries: wireEntries(entries.slice(0, args.limit ?? config.maxListEntries)),
      })
    },
    presentCall: memoryCallView('Search persistent memories'),
  }))

  ctx.tools.register(defineTool({
    name: 'memory_forget',
    description: 'Remove one saved persistent memory by id. Use an id from memory_list or memory_search.',
    parameters: {
      id: { type: 'string', required: true, description: 'The memory id to remove.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { forgotten: { type: 'boolean', required: true } },
      },
      render: (_args, value) => [{ type: 'text', text: value.forgotten ? 'Memory forgotten.' : 'No such memory.' }],
    },
    async execute(args, exec) {
      const agent = requireAgent(exec)
      return { forgotten: await memory.forget(agent, MemoryId(args.id)) }
    },
    presentCall: memoryCallView('Forget persistent memory'),
  }))

  ctx.systemPrompt.section({
    name: 'app:memory',
    order: 50,
    text: (context) => {
      const agent = context.agent
      if (agent === undefined) return ''
      return renderMemorySection(memory.list(agent, { limit: config.maxContextEntries }))
    },
  })
}

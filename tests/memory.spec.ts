/**
 * Memory plugin over the real published storage seam: json backend in a temp
 * root, the real DomainFacility, and the real plugin body. Exercises store
 * semantics, workspace isolation, eviction, tools, and prompt injection.
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { CallId } from '@deepseek-ai/dsh-llm'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import Storage from '@deepseek-ai/dsh-storage'
import StorageJson from '@deepseek-ai/dsh-storage-json'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as plugin from '../src/index.ts'

let roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** A parent Agent backed by a real Session — the tools read `agent.session`. */
function agentWithSession(cwd?: string, id = 'parent-1'): Agent & { session: Session } {
  const header = {
    version: 0,
    id: SessionId(id),
    createdAt: Date.now(),
    ...cwd === undefined ? {} : { cwd },
  }
  const session = Session.create(SessionId(id), [], header)
  return { id: SessionId(id), session } as unknown as Agent & { session: Session }
}

async function boot() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-memory-'))
  roots.push(root)
  const ctx = new Context()
  await ctx.plugin(Storage)
  await ctx.plugin(StorageJson, { root })
  const facility = new DomainFacility(ctx, { backend: 'json', routes: {} })
  ctx.storage.mount('domain', facility)
  ctx.provide('storageDomain', facility)
  await ctx.plugin(SystemPrompt, { persona: '' })
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(plugin, {})
  return { ctx, root }
}

let callCounter = 0
function callTool(ctx: Context, name: string, args: unknown, agent: Agent) {
  return ctx.tools.execute({
    signal: new AbortController().signal,
    callId: CallId(`call-${++callCounter}`),
    name,
    arguments: args,
    agent,
  })
}

function text(result: { content: { type: string; text?: string }[] }): string {
  return result.content.filter(b => b.type === 'text').map(b => b.text).join('')
}

describe('dsh-memory store', () => {
  it('saves, lists newest-first, searches, and forgets within one workspace', async () => {
    const { ctx } = await boot()
    const a = agentWithSession('/proj')
    const first = await ctx.memory.save(a, { text: 'the deployment listens on port 3080', tags: ['deploy', 'PORT'] })
    const second = await ctx.memory.save(a, { text: 'prefer pnpm over yarn', importance: 'high' })

    expect(first.id).not.toBe(second.id)
    expect(first).toMatchObject({
      workspace: '/proj',
      text: 'the deployment listens on port 3080',
      tags: ['deploy', 'port'],
      importance: 'medium',
    })
    expect(ctx.memory.list(a).map(entry => entry.id)).toEqual([second.id, first.id])
    expect(ctx.memory.list(a, { limit: 1 }).map(entry => entry.id)).toEqual([second.id])
    expect(ctx.memory.search(a, 'port').map(entry => entry.id)).toEqual([first.id])
    expect(ctx.memory.search(a, 'PNPM').map(entry => entry.id)).toEqual([second.id])
    expect(ctx.memory.search(a, 'nope')).toEqual([])

    expect(await ctx.memory.forget(a, first.id)).toBe(true)
    expect(await ctx.memory.forget(a, first.id)).toBe(false)
    expect(ctx.memory.list(a).map(entry => entry.id)).toEqual([second.id])
    await ctx.fiber.dispose()
  })

  it('isolates workspaces and refuses foreign forgets', async () => {
    const { ctx } = await boot()
    const a = agentWithSession('/proj-a')
    const b = agentWithSession('/proj-b')
    const saved = await ctx.memory.save(a, { text: 'secret of project a' })

    expect(ctx.memory.list(b)).toEqual([])
    expect(ctx.memory.search(b, 'secret')).toEqual([])
    await expect(ctx.memory.forget(b, saved.id)).rejects.toThrow('another workspace')
    expect(ctx.memory.list(a)).toHaveLength(1)
    await ctx.fiber.dispose()
  })

  it('rejects empty and oversized text and normalizes tags', async () => {
    const { ctx } = await boot()
    const a = agentWithSession('/proj')
    await expect(ctx.memory.save(a, { text: '   ' })).rejects.toThrow('non-empty')
    await expect(ctx.memory.save(a, { text: 'x'.repeat(2001) })).rejects.toThrow('character cap')
    const saved = await ctx.memory.save(a, { text: 'ok', tags: ['  A ', 'a', '', 'B'] })
    expect(saved.tags).toEqual(['a', 'b'])
    await ctx.fiber.dispose()
  })

  it('evicts the oldest entries past the per-workspace cap', async () => {
    const ctx = await bootContext({ maxEntriesPerWorkspace: 2 })
    const a = agentWithSession('/proj')
    const first = await ctx.memory.save(a, { text: 'one' })
    await ctx.memory.save(a, { text: 'two' })
    const third = await ctx.memory.save(a, { text: 'three' })
    expect(ctx.memory.list(a).map(entry => entry.id)).toEqual([third.id])
    expect(ctx.memory.search(a, 'one')).toEqual([])
    await ctx.fiber.dispose()
  })

  it('survives a store reopen (durability across boots)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-memory-'))
    roots.push(root)
    const first = await bootContext({}, root)
    const saved = await first.memory.save(agentWithSession('/proj'), { text: 'durable fact' })
    await first.fiber.dispose()

    const second = await bootContext({}, root)
    const b = agentWithSession('/proj', 'session-2')
    expect(second.memory.list(b)[0]).toMatchObject({ id: saved.id, text: 'durable fact', workspace: '/proj' })
    await second.fiber.dispose()
  })
})

describe('dsh-memory tools and prompt section', () => {
  it('registers the four memory tools', async () => {
    const { ctx } = await boot()
    const names = ctx.tools.schemas().map(s => s.name).filter(name => name.startsWith('memory_'))
    expect(names.sort()).toEqual(['memory_forget', 'memory_list', 'memory_search', 'memory_write'])
    await ctx.fiber.dispose()
  })

  it('saves through memory_write and recalls through list/search/forget', async () => {
    const { ctx } = await boot()
    const agent = agentWithSession('/proj')
    await callTool(ctx, 'memory_write', { text: 'port 3080' }, agent)
    await callTool(ctx, 'memory_write', { text: 'prefer pnpm' }, agent)

    const list = await callTool(ctx, 'memory_list', {}, agent)
    expect(text(list)).toContain('2 saved memory/memories:')
    expect(text(list)).toContain('prefer pnpm')
    expect(text(list)).toContain('(id: ')

    const search = await callTool(ctx, 'memory_search', { query: 'port' }, agent)
    expect(text(search)).toContain('port 3080')
    expect(text(search)).not.toContain('prefer pnpm')

    const id = ctx.memory.list(agent)[1]!.id
    const forgotten = await callTool(ctx, 'memory_forget', { id }, agent)
    expect(text(forgotten)).toBe('Memory forgotten.')
    const missing = await callTool(ctx, 'memory_forget', { id: 'missing' }, agent)
    expect(text(missing)).toBe('No such memory.')
    await ctx.fiber.dispose()
  })

  it('renders the workspace memory into the app:memory prompt section', async () => {
    const { ctx } = await boot()
    const agent = agentWithSession('/proj')
    await callTool(ctx, 'memory_write', { text: 'the deployment listens on port 3080', importance: 'high' }, agent)
    const assembly = await ctx.systemPrompt.assemble({ agent })
    const section = assembly.sections.find(entry => entry.name === 'app:memory')
    expect(section?.text).toContain('Persistent memories from earlier sessions')
    expect(section?.text).toContain('[high] the deployment listens on port 3080')
    await ctx.fiber.dispose()
  })
})

async function bootContext(config: Partial<plugin.Config> = {}, root?: string) {
  const actualRoot = root ?? mkdtempSync(join(tmpdir(), 'dsh-memory-'))
  if (root === undefined) roots.push(actualRoot)
  const ctx = new Context()
  await ctx.plugin(Storage)
  await ctx.plugin(StorageJson, { root: actualRoot })
  const facility = new DomainFacility(ctx, { backend: 'json', routes: {} })
  ctx.storage.mount('domain', facility)
  ctx.provide('storageDomain', facility)
  const fiber = await ctx.plugin(plugin, {
    maxEntriesPerWorkspace: config.maxEntriesPerWorkspace ?? 500,
    maxTextChars: config.maxTextChars ?? 2000,
    maxContextEntries: config.maxContextEntries ?? 8,
    maxListEntries: config.maxListEntries ?? 50,
  })
  return { ctx, fiber, memory: ctx.memory }
}

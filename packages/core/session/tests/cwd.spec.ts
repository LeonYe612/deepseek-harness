/** Effective-cwd folding: the latest `session/cwd` event over the creation-time header. */

import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SessionStore, { SessionId, resolveSessionCwd } from '@deepseek-ai/dsh-session'

async function setup(): Promise<{ ctx: Context; sessions: SessionStore }> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  return { ctx, sessions: ctx.sessions }
}

describe('Session.effectiveCwd', () => {
  it('folds the latest session/cwd event and falls back to the header', async () => {
    const { ctx } = await setup()
    const session = ctx.sessions.create(SessionId('cwd-fold'), { meta: { cwd: '/old' } })
    expect(session.effectiveCwd()).toBe('/old')
    session.append('session/cwd', { cwd: '/new', source: { kind: 'user' } })
    expect(session.effectiveCwd()).toBe('/new')
    session.append('session/cwd', { cwd: '/newer', source: { kind: 'user' } })
    expect(session.effectiveCwd()).toBe('/newer')
  })

  it('keeps an empty-string cwd event as a value, not a missing one', async () => {
    const { ctx } = await setup()
    const session = ctx.sessions.create(SessionId('cwd-empty'), { meta: { cwd: '/old' } })
    session.append('session/cwd', { cwd: '', source: { kind: 'user' } })
    expect(session.effectiveCwd()).toBe('')
    // A later non-cwd append forces a re-fold; the standing '' must survive it.
    session.append('turn/start', { turn: 1 })
    expect(session.effectiveCwd()).toBe('')
  })

  it('keeps the folded value across unrelated events and stays undefined without any source', async () => {
    const { ctx } = await setup()
    const session = ctx.sessions.create(SessionId('cwd-interleaved'), { meta: { cwd: '/old' } })
    session.append('session/cwd', { cwd: '/new', source: { kind: 'user' } })
    session.append('turn/start', { turn: 1 })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    expect(session.effectiveCwd()).toBe('/new')

    const bare = ctx.sessions.create(SessionId('cwd-none'))
    expect(bare.effectiveCwd()).toBeUndefined()
  })
})

describe('resolveSessionCwd', () => {
  it('folds the latest event over the header from a cold header-plus-log view', async () => {
    const { ctx } = await setup()
    const source = ctx.sessions.create(SessionId('cwd-cold'), { meta: { cwd: '/old' } })
    source.append('session/cwd', { cwd: '/new', source: { kind: 'user' } })
    source.append('session/cwd', { cwd: '/newer', source: { kind: 'user' } })
    expect(resolveSessionCwd({ header: source.header, events: source.events })).toBe('/newer')

    const plain = ctx.sessions.create(SessionId('cwd-cold-plain'), { meta: { cwd: '/old' } })
    expect(resolveSessionCwd({ header: plain.header, events: plain.events })).toBe('/old')

    const bare = ctx.sessions.create(SessionId('cwd-cold-none'))
    expect(resolveSessionCwd({ header: bare.header, events: bare.events })).toBeUndefined()
  })
})

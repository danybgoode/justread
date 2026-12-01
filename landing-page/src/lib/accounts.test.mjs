// Pure-logic tests for the one-account decisions. Node strips the .ts types; nothing here loads Next or pg.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { bearerMatches, parseIdentity, resolveAccount, ACCOUNT_KEY_DESCRIPTION } from './accounts.ts'

const KEY = 'k'.repeat(40)

test('the bearer must match exactly, and a short or missing key never matches', () => {
  assert.equal(bearerMatches(`Bearer ${KEY}`, KEY), true)
  assert.equal(bearerMatches(`Bearer ${KEY}x`, KEY), false)
  assert.equal(bearerMatches(KEY, KEY), false)
  assert.equal(bearerMatches(null, KEY), false)
  assert.equal(bearerMatches('Bearer short', 'short'), false)
  assert.equal(bearerMatches('Bearer ', undefined), false)
})

test('identity: email is normalised, verification must be literally true, junk is refused', () => {
  assert.deepEqual(parseIdentity({ sub: 'google-oauth2|1', email: ' Ana@Example.MX ', email_verified: true }), {
    sub: 'google-oauth2|1', email: 'ana@example.mx', emailVerified: true,
  })
  assert.equal(parseIdentity({ sub: 'auth0|1', email: 'a@b.mx', email_verified: 'true' }).emailVerified, false)
  assert.equal(parseIdentity({ sub: 'a b', email: 'a@b.mx' }), null)
  assert.equal(parseIdentity({ sub: 'auth0|1', email: 'not-an-email' }), null)
  assert.equal(parseIdentity(null), null)
})

function fakeDeps(users = [], keys = []) {
  const calls = []
  let nextId = 100
  return {
    calls,
    users,
    keys,
    deps: {
      findBySub: async (sub) => users.find((u) => u.openidConnectId === sub) ?? null,
      findByUsername: async (name) => users.find((u) => u.username === name) ?? null,
      linkSub: async (id, sub) => { calls.push(['link', id, sub]); users.find((u) => u.id === id).openidConnectId = sub },
      createUser: async (username, sub) => { calls.push(['create', username, sub]); const u = { id: nextId++, username, openidConnectId: sub }; users.push(u); return u },
      findKey: async (id, d) => keys.find((k) => k.userId === id && k.d === d)?.token ?? null,
      createKey: async (id, d) => { calls.push(['key', id, d]); const token = `tok-${id}`; keys.push({ userId: id, d, token }); return token },
    },
  }
}

const ana = { sub: 'google-oauth2|ana', email: 'ana@example.mx', emailVerified: true }

test('a returning reader gets their account and the key they already have; nothing is created', async () => {
  const f = fakeDeps([{ id: 7, username: 'ana@example.mx', openidConnectId: ana.sub }], [{ userId: 7, d: ACCOUNT_KEY_DESCRIPTION, token: 'old' }])
  const r = await resolveAccount(ana, f.deps)
  assert.deepEqual(r, { ok: true, userId: 7, username: 'ana@example.mx', token: 'old', created: false, linked: false })
  assert.deepEqual(f.calls, [])
})

test('a new reader gets an account linked to their identity, and one key', async () => {
  const f = fakeDeps()
  const r = await resolveAccount(ana, f.deps)
  assert.equal(r.ok && r.created, true)
  assert.deepEqual(f.calls, [['create', 'ana@example.mx', ana.sub], ['key', 100, ACCOUNT_KEY_DESCRIPTION]])
})

test('a legacy email+password account is linked when the email is verified', async () => {
  const f = fakeDeps([{ id: 3, username: 'ana@example.mx', openidConnectId: '' }])
  const r = await resolveAccount(ana, f.deps)
  assert.equal(r.ok && r.linked, true)
  assert.deepEqual(f.calls[0], ['link', 3, ana.sub])
})

test('an unverified email never takes over an existing account', async () => {
  const f = fakeDeps([{ id: 3, username: 'ana@example.mx', openidConnectId: '' }])
  const r = await resolveAccount({ ...ana, emailVerified: false }, f.deps)
  assert.deepEqual(r, { ok: false, status: 409, error: 'email_unverified' })
  assert.deepEqual(f.calls, [])
})

test('an account already linked to another identity is never relinked', async () => {
  const f = fakeDeps([{ id: 3, username: 'ana@example.mx', openidConnectId: 'auth0|someone-else' }])
  const r = await resolveAccount(ana, f.deps)
  assert.deepEqual(r, { ok: false, status: 409, error: 'linked_elsewhere' })
  assert.deepEqual(f.calls, [])
})

import { parseSubscribeRequest, MAX_CHOSEN_FEEDS } from './accounts.ts'

const TOKEN = 'a'.repeat(64)

test('subscribe: keeps http(s) feeds, defaults the category, drops duplicates', () => {
  const got = parseSubscribeRequest({ token: TOKEN, feeds: [
    { url: 'https://a.mx/rss', category: ' Política ' },
    { url: 'https://a.mx/rss', category: 'Otra' },
    { url: 'http://b.mx/feed' },
  ] })
  assert.deepEqual(got, { token: TOKEN, feeds: [
    { url: 'https://a.mx/rss', category: 'Política' },
    { url: 'http://b.mx/feed', category: 'Otros' },
  ] })
})

test('subscribe: refuses a bad token, a non-http URL, an empty or oversized list', () => {
  assert.equal(parseSubscribeRequest({ token: 'nope', feeds: [{ url: 'https://a.mx' }] }), null)
  assert.equal(parseSubscribeRequest({ token: TOKEN, feeds: [{ url: 'javascript:alert(1)' }] }), null)
  assert.equal(parseSubscribeRequest({ token: TOKEN, feeds: [] }), null)
  const many = Array.from({ length: MAX_CHOSEN_FEEDS + 1 }, (_, i) => ({ url: `https://x.mx/${i}` }))
  assert.equal(parseSubscribeRequest({ token: TOKEN, feeds: many }), null)
})

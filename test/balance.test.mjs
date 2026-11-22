import assert from 'node:assert/strict'
import test from 'node:test'
import { readGrant } from '../lib/balance.js'

const CREDENTIALS = `version: 1
records:
  client-connection/browser-session:
    kind: secret
  deepseek-account-platform/default:
    kind: grant
    payload:
      version: 1
      token: abc123def456
      issuer: https://platform.deepseek.com
refs:
  DEEPSEEK_API_KEY: env
`

test('解析本机 DeepSeek 平台凭据', () => {
  const grant = readGrant(CREDENTIALS)
  assert.equal(grant.token, 'abc123def456')
  assert.equal(grant.issuer, 'https://platform.deepseek.com')
})

test('没有凭据时返回 undefined', () => {
  assert.equal(readGrant('version: 1\nrecords: {}\n'), undefined)
  assert.equal(readGrant(''), undefined)
})

test('凭据块不完整时返回 undefined', () => {
  assert.equal(readGrant('deepseek-account-platform/default:\n    kind: grant\n'), undefined)
})

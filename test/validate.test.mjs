import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { parseContract, parseEnv, validateEnv } from '../dist/index.js'

test('validates env files against a contract', () => {
  const rules = parseContract(`
    DATABASE_URL type=url
    PORT type=integer default=3000
    NODE_ENV values=development,test,production
    SENTRY_DSN? type=url
  `)
  const env = parseEnv(`
    DATABASE_URL=https://example.com/db
    NODE_ENV=production
  `)

  assert.deepEqual(validateEnv(rules, env), { ok: true, issues: [], checked: 4 })
})

test('reports missing and invalid variables', () => {
  const rules = parseContract('API_URL type=url\nWORKERS type=integer')
  const env = parseEnv('API_URL=not-a-url\nEXTRA=value')
  const result = validateEnv(rules, env)

  assert.equal(result.ok, false)
  assert.equal(result.issues.some((issue) => issue.name === 'API_URL'), true)
  assert.equal(result.issues.some((issue) => issue.name === 'WORKERS'), true)
  assert.equal(result.issues.some((issue) => issue.name === 'EXTRA' && issue.level === 'warning'), true)
})

test('can treat unknown variables as strict errors', () => {
  const rules = parseContract('PORT type=integer')
  const env = parseEnv('PORT=3000\nEXTRA=true')
  const result = validateEnv(rules, env, { strictUnknown: true })

  assert.equal(result.ok, false)
  assert.deepEqual(result.issues.map((issue) => issue.level), ['error'])
})

test('handles missing and empty keys with required, optional, and default rules', () => {
  const rules = parseContract(`
    SAMPLE_REQUIRED_NUM type=number
    SAMPLE_EMPTY_NUM type=number
    SAMPLE_OPTIONAL_NUM? type=number
    SAMPLE_DEFAULT_NUM type=number default=2.5
  `)
  const env = parseEnv('SAMPLE_EMPTY_NUM=')
  const result = validateEnv(rules, env)

  assert.equal(result.ok, false)
  assert.deepEqual(result.issues, [
    { name: 'SAMPLE_REQUIRED_NUM', level: 'error', message: 'required variable is missing' },
    { name: 'SAMPLE_EMPTY_NUM', level: 'error', message: 'required variable is missing' },
  ])
  assert.equal(result.checked, 4)
})

test('rejects non-finite, whitespace, padded, and non-decimal numeric values', () => {
  const invalidValues = [
    '   ',
    '\t',
    ' 42 ',
    'Infinity',
    '-Infinity',
    '+Infinity',
    '1e309',
    '-1e309',
    'NaN',
    '0x10',
    '0b10',
    '0o10',
    '1_000',
    '12px',
    '.',
    '+',
    '-',
    '1..2',
    '1e',
  ]

  for (const value of invalidValues) {
    const rules = parseContract('SAMPLE_RATE type=number')
    const result = validateEnv(rules, { SAMPLE_RATE: value })
    assert.deepEqual(
      result,
      {
        ok: false,
        issues: [{ name: 'SAMPLE_RATE', level: 'error', message: 'expected a number' }],
        checked: 1,
      },
      `expected ${JSON.stringify(value)} to be rejected`,
    )
  }

  const parsedWhitespace = parseEnv('SAMPLE_RATE="   "')
  assert.equal(validateEnv(parseContract('SAMPLE_RATE type=number'), parsedWhitespace).ok, false)

  const invalidDefault = parseContract('SAMPLE_TIMEOUT type=number default=Infinity')
  assert.deepEqual(validateEnv(invalidDefault, {}), {
    ok: false,
    issues: [{ name: 'SAMPLE_TIMEOUT', level: 'error', message: 'expected a number' }],
    checked: 1,
  })
})

test('accepts valid finite decimal numeric values and rejects invalid integers', () => {
  const validValues = ['0', '-0', '42', '-3.14', '+1.25', '.5', '5.', '1e5', '1.5E-3']

  for (const value of validValues) {
    const rules = parseContract('SAMPLE_WEIGHT type=number')
    const result = validateEnv(rules, { SAMPLE_WEIGHT: value })
    assert.deepEqual(
      result,
      { ok: true, issues: [], checked: 1 },
      `expected ${JSON.stringify(value)} to be accepted`,
    )
  }

  const intRules = parseContract('SAMPLE_RETRIES type=integer')
  for (const value of ['1.5', 'Infinity', ' 3 ', 'abc']) {
    const result = validateEnv(intRules, { SAMPLE_RETRIES: value })
    assert.deepEqual(result, {
      ok: false,
      issues: [{ name: 'SAMPLE_RETRIES', level: 'error', message: 'expected an integer' }],
      checked: 1,
    })
  }
})

test('CLI rejects missing keys and invalid numeric values without printing values', () => {
  const dir = mkdtempSync(join(tmpdir(), 'env-contract-test-'))
  try {
    const contractPath = join(dir, 'sample.contract')
    const envPath = join(dir, 'sample.env')
    writeFileSync(
      contractPath,
      ['SAMPLE_MISSING type=number', 'SAMPLE_RATIO type=number', 'SAMPLE_LIMIT type=number'].join('\n'),
    )
    writeFileSync(
      envPath,
      ['SAMPLE_RATIO=Infinity', 'SAMPLE_LIMIT="   "'].join('\n'),
    )

    const cliPath = new URL('../dist/cli.js', import.meta.url).pathname
    const run = spawnSync(process.execPath, [cliPath, '--contract', contractPath, '--env', envPath, '--json'], {
      encoding: 'utf8',
    })

    assert.equal(run.status, 1)
    assert.equal(run.stdout.includes('Infinity'), false)
    const parsed = JSON.parse(run.stdout)
    assert.deepEqual(parsed, {
      ok: false,
      issues: [
        { name: 'SAMPLE_MISSING', level: 'error', message: 'required variable is missing' },
        { name: 'SAMPLE_RATIO', level: 'error', message: 'expected a number' },
        { name: 'SAMPLE_LIMIT', level: 'error', message: 'expected a number' },
      ],
      checked: 3,
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

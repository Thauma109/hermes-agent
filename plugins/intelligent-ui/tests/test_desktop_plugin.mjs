import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import module from 'node:module'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_JS = path.resolve(__dirname, '..', 'desktop', 'plugin.js')

// Register minimal virtual ESM hooks for @hermes/plugin-sdk, react, react/jsx-runtime
// so we import and test the REAL desktop/plugin.js verbatim with zero transpilation.
const mockCalls = { navigated: [], submitted: [], notified: [] }
const sdkStub = `
export const TOOL_MEDIA_RENDERER_AREA = 'transcript.toolMedia'
export const TRANSCRIPT_DIRECTIVE_AREA = 'transcript.directives'
export const ROUTES_AREA = 'routes'
export const PALETTE_AREA = 'palette'
export const host = {
  navigate: p => globalThis.__iuiTestCalls.navigated.push(p),
  notify: m => globalThis.__iuiTestCalls.notified.push(m),
  composer: {
    submit: (sid, text) => { globalThis.__iuiTestCalls.submitted.push({ sid, text }); return true },
    insertText: async () => true
  }
}
`
const reactStub = `
export const useCallback = fn => fn
export const useEffect = () => {}
export const useMemo = fn => fn()
export const useRef = v => ({ current: v })
export const useState = v => [typeof v === 'function' ? v() : v, () => {}]
`
const jsxStub = `
export const Fragment = Symbol('Fragment')
export const jsx = (type, props) => ({ type, props })
export const jsxs = (type, props) => ({ type, props })
`

globalThis.__iuiTestCalls = mockCalls

module.registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@hermes/plugin-sdk' || specifier === 'react' || specifier === 'react/jsx-runtime') {
      return { shortCircuit: true, url: `iui-mock:${specifier}` }
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url === 'iui-mock:@hermes/plugin-sdk') return { shortCircuit: true, format: 'module', source: sdkStub }
    if (url === 'iui-mock:react') return { shortCircuit: true, format: 'module', source: reactStub }
    if (url === 'iui-mock:react/jsx-runtime') return { shortCircuit: true, format: 'module', source: jsxStub }
    return nextLoad(url, context)
  }
})

const mod = await import(PLUGIN_JS)

test('desktop/plugin.js only imports allowed SDK and React specifiers', () => {
  const src = fs.readFileSync(PLUGIN_JS, 'utf8')
  const imports = [...src.matchAll(/^\s*import\s+[\s\S]*?\s+from\s+['"]([^'"]+)['"]/gm)].map(m => m[1])
  assert.deepEqual(imports.sort(), ['@hermes/plugin-sdk', 'react', 'react/jsx-runtime'])
})

test('evaluateExpression handles arithmetic, precedence, ternary, logic, and safe helpers', () => {
  const { evaluateExpression } = mod
  assert.equal(evaluateExpression('2 + 3 * 4', {}), 14)
  assert.equal(evaluateExpression('(2 + 3) * 4', {}), 20)
  assert.equal(evaluateExpression('2 ** 3', {}), 8)
  assert.equal(evaluateExpression('10 / 0', {}), 0)
  assert.equal(evaluateExpression('round(225 * bagels / 3)', { bagels: 7 }), 525)
  assert.equal(evaluateExpression('round(6 * bagels / 3, 1)', { bagels: 7 }), 14)
  assert.equal(evaluateExpression("unit == 'F' ? '53°F' : '12°C'", { unit: 'F' }), '53°F')
  assert.equal(evaluateExpression("unit == 'F' ? '53°F' : '12°C'", { unit: 'C' }), '12°C')
  assert.equal(evaluateExpression('clamp(x, 0, 10)', { x: 42 }), 10)
  assert.equal(evaluateExpression('sum(nums)', { nums: [10, 20, 30] }), 60)
  assert.equal(evaluateExpression('avg(nums)', { nums: [10, 20, 30] }), 20)
  assert.equal(evaluateExpression('items[1].name', { items: [{ name: 'a' }, { name: 'b' }] }), 'b')
  assert.equal(evaluateExpression('currency(1250, "$")', {}), '$1,250')
  assert.equal(evaluateExpression('percent(0.125, 1)', {}), '12.5%')
})

test('evaluateExpression blocks prototype traversal and unknown functions', () => {
  const { evaluateExpression } = mod
  assert.equal(evaluateExpression('obj.__proto__', { obj: {} }), undefined)
  assert.equal(evaluateExpression('obj.constructor', { obj: {} }), undefined)
  assert.equal(evaluateExpression('obj["prototype"]', { obj: {} }), undefined)
  assert.equal(evaluateExpression('eval("1+1")', {}), undefined)
})

test('interpolateText, evaluateValue, and isNodeVisible work with state bindings', () => {
  const { interpolateText, evaluateValue, isNodeVisible } = mod
  assert.equal(interpolateText('Total: {{ round(price * qty, 2) }} USD', { price: 3.5, qty: 4 }), 'Total: 14 USD')
  assert.equal(evaluateValue('{{ x + 5 }}', { x: 7 }), 12)
  assert.equal(isNodeVisible({ visible: '{{ show }}' }, { show: true }), true)
  assert.equal(isNodeVisible({ visible: '{{ show }}' }, { show: false }), false)
  assert.equal(isNodeVisible({ visible: '{{ count > 0 }}' }, { count: 0 }), false)
  assert.equal(isNodeVisible({ visible: '{{ count > 0 }}' }, { count: 3 }), true)
})

test('computeWordDiff detects added, removed, and unchanged segments accurately', () => {
  const { computeWordDiff } = mod
  const ops = computeWordDiff('The beta opens Tuesday.', 'The beta opens Thursday.')
  const reconstructedBefore = ops.filter(o => o.kind !== 'added').map(o => o.text).join('')
  const reconstructedAfter = ops.filter(o => o.kind !== 'removed').map(o => o.text).join('')
  assert.equal(reconstructedBefore, 'The beta opens Tuesday.')
  assert.equal(reconstructedAfter, 'The beta opens Thursday.')
  assert.ok(ops.some(o => o.kind === 'removed' && o.text.includes('Tuesday.')))
  assert.ok(ops.some(o => o.kind === 'added' && o.text.includes('Thursday.')))
})

test('extractSpecFromToolResult and decodeDataUrlJson handle UTF-8 and JSON strings', () => {
  const { extractSpecFromToolResult, decodeDataUrlJson } = mod
  const sample = { id: 'ui-1', title: '中文标题 ✨', state: { n: 2 }, root: { type: 'text', content: 'hi' } }
  assert.deepEqual(extractSpecFromToolResult(JSON.stringify({ ok: true, spec: sample })), sample)
  assert.deepEqual(extractSpecFromToolResult({ ok: true, spec: sample }), sample)

  const b64 = Buffer.from(JSON.stringify(sample), 'utf8').toString('base64')
  const decoded = decodeDataUrlJson(`data:application/json;base64,${b64}`)
  assert.deepEqual(decoded, sample)
})

test('plugin registers tool media, transcript directive, gallery route, and palette command', () => {
  const contributions = []
  const fakeCtx = {
    register: entry => contributions.push(entry)
  }
  assert.equal(mod.default.id, 'intelligent-ui')
  mod.default.register(fakeCtx)

  const byArea = new Map(contributions.map(c => [c.area, c]))
  assert.ok(byArea.has('transcript.toolMedia'))
  assert.deepEqual(byArea.get('transcript.toolMedia').data.tools, ['render_ui'])
  assert.ok(byArea.has('transcript.directives'))
  assert.equal(byArea.get('transcript.directives').data.name, 'iui')
  assert.ok(byArea.has('routes'))
  assert.equal(byArea.get('routes').data.path, '/intelligent-ui')
  assert.ok(byArea.has('palette'))

  // Triggering the palette command navigates to the gallery route.
  byArea.get('palette').data.run()
  assert.ok(mockCalls.navigated.includes('/intelligent-ui'))

  // Every built-in gallery example has a valid root node.
  assert.ok(Array.isArray(mod.GALLERY_EXAMPLES) && mod.GALLERY_EXAMPLES.length >= 4)
  for (const example of mod.GALLERY_EXAMPLES) {
    assert.ok(example.id && example.title && example.root && example.root.type)
  }
})

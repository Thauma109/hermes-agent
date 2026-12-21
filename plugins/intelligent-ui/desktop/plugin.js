/**
 * Hermes Desktop Intelligent UI Plugin (self-contained ESM — zero build step).
 *
 * Registers:
 *  - TOOL_MEDIA_RENDERER_AREA (`tools: ['render_ui']`) — renders `MEDIA:*.iui.json` inline
 *  - TRANSCRIPT_DIRECTIVE_AREA (`name: 'iui'`) — renders `::iui{id="..."}` via ctx.rest
 *  - ROUTES_AREA (`/intelligent-ui`) + PALETTE_AREA — interactive Gallery & Live Spec Tester
 *
 * Security invariants (passes hermes_cli/plugin_validate_desktop.py):
 *  - Imports ONLY `@hermes/plugin-sdk`, `react`, `react/jsx-runtime`
 *  - Zero `eval`, zero `new Function`, zero raw script injection, zero core DOM queries
 *  - Safe recursive-descent expression parser with prototype-pollution guards
 *  - HTML escape-hatch runs inside `<iframe sandbox="allow-scripts">` with opaque origin
 */

import * as sdk from '@hermes/plugin-sdk'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Fragment, jsx, jsxs } from 'react/jsx-runtime'

const PLUGIN_ID = 'intelligent-ui'
const GALLERY_ROUTE = '/intelligent-ui'
const BLOCKED_PROPS = new Set(['__proto__', 'constructor', 'prototype'])
const MAX_EXPR_TOKENS = 256
const MAX_EXPR_DEPTH = 32
const MAX_SEND_LENGTH = 500

// ─── Safe Recursive-Descent Expression Evaluator (zero eval) ─────────────────

function tokenizeExpr(src) {
  const tokens = []
  let i = 0
  const n = src.length
  while (i < n && tokens.length < MAX_EXPR_TOKENS) {
    const ch = src[i]
    if (/\s/.test(ch)) {
      i += 1
      continue
    }
    if (ch >= '0' && ch <= '9' || (ch === '.' && src[i + 1] >= '0' && src[i + 1] <= '9')) {
      let end = i
      let seenDot = false
      while (end < n) {
        const c = src[end]
        if (c >= '0' && c <= '9') {
          end += 1
        } else if (c === '.' && !seenDot) {
          seenDot = true
          end += 1
        } else {
          break
        }
      }
      tokens.push({ type: 'num', value: Number(src.slice(i, end)) })
      i = end
      continue
    }
    if (ch === '"' || ch === "'") {
      const quote = ch
      let out = ''
      i += 1
      while (i < n && src[i] !== quote) {
        if (src[i] === '\\' && i + 1 < n) {
          out += src[i + 1]
          i += 2
        } else {
          out += src[i]
          i += 1
        }
      }
      i += 1
      tokens.push({ type: 'str', value: out })
      continue
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let end = i + 1
      while (end < n && /[A-Za-z0-9_$]/.test(src[end])) end += 1
      const word = src.slice(i, end)
      if (word === 'true') tokens.push({ type: 'bool', value: true })
      else if (word === 'false') tokens.push({ type: 'bool', value: false })
      else if (word === 'null') tokens.push({ type: 'null', value: null })
      else tokens.push({ type: 'ident', value: word })
      i = end
      continue
    }
    const two = src.slice(i, i + 2)
    if (['**', '==', '!=', '<=', '>=', '&&', '||'].includes(two)) {
      tokens.push({ type: 'op', value: two })
      i += 2
      continue
    }
    if ('+-*/%<>!?:()[].,'.includes(ch)) {
      tokens.push({ type: 'op', value: ch })
      i += 1
      continue
    }
    throw new Error(`Unexpected token: ${ch}`)
  }
  return tokens
}

function toNum(v, fallback = 0) {
  const n = Number(v)
  return Number.isFinite(n) ? n : fallback
}

const SAFE_FUNCS = {
  round: (x, digits = 0) => {
    const d = Math.max(0, Math.min(8, Math.trunc(toNum(digits, 0))))
    const factor = Math.pow(10, d)
    return Math.round(toNum(x) * factor) / factor
  },
  floor: x => Math.floor(toNum(x)),
  ceil: x => Math.ceil(toNum(x)),
  abs: x => Math.abs(toNum(x)),
  min: (...args) => (args.length ? Math.min(...args.map(v => toNum(v))) : 0),
  max: (...args) => (args.length ? Math.max(...args.map(v => toNum(v))) : 0),
  clamp: (x, lo, hi) => Math.max(toNum(lo), Math.min(toNum(hi), toNum(x))),
  fixed: (x, digits = 2) => toNum(x).toFixed(Math.max(0, Math.min(8, Math.trunc(toNum(digits, 2))))),
  fmt: (x, digits) => {
    const num = toNum(x)
    if (digits !== undefined) {
      const d = Math.max(0, Math.min(6, Math.trunc(toNum(digits, 0))))
      return num.toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d })
    }
    return num.toLocaleString()
  },
  currency: (x, symbol = '$', digits = 0) => {
    const num = toNum(x)
    const d = Math.max(0, Math.min(4, Math.trunc(toNum(digits, 0))))
    const sign = num < 0 ? '-' : ''
    const formatted = Math.abs(num).toLocaleString(undefined, {
      minimumFractionDigits: d,
      maximumFractionDigits: d
    })
    return `${sign}${String(symbol)}${formatted}`
  },
  percent: (x, digits = 1) => `${(toNum(x) * 100).toFixed(Math.max(0, Math.min(4, Math.trunc(toNum(digits, 1)))))}%`,
  pow: (a, b) => Math.pow(toNum(a), toNum(b)),
  sqrt: x => Math.sqrt(Math.max(0, toNum(x))),
  sum: arr => (Array.isArray(arr) ? arr.reduce((acc, v) => acc + toNum(v), 0) : toNum(arr)),
  avg: arr => (Array.isArray(arr) && arr.length ? arr.reduce((acc, v) => acc + toNum(v), 0) / arr.length : 0),
  len: x => (Array.isArray(x) || typeof x === 'string' ? x.length : 0),
  upper: x => String(x ?? '').toUpperCase(),
  lower: x => String(x ?? '').toLowerCase()
}

export function evaluateExpression(source, state) {
  if (typeof source !== 'string') return source
  const trimmed = source.trim()
  if (!trimmed) return ''
  const tokens = tokenizeExpr(trimmed)
  let pos = 0

  const peek = () => tokens[pos]
  const eat = (expected) => {
    const tok = tokens[pos]
    if (!tok || (expected !== undefined && tok.value !== expected)) {
      throw new Error(`Expected ${expected}`)
    }
    pos += 1
    return tok
  }
  const matchOp = (...ops) => {
    const tok = peek()
    if (tok && tok.type === 'op' && ops.includes(tok.value)) {
      pos += 1
      return tok.value
    }
    return null
  }

  function parseTernary(depth) {
    if (depth > MAX_EXPR_DEPTH) throw new Error('Expression too deep')
    const cond = parseOr(depth + 1)
    if (matchOp('?')) {
      const truthy = parseTernary(depth + 1)
      eat(':')
      const falsy = parseTernary(depth + 1)
      return cond ? truthy : falsy
    }
    return cond
  }

  function parseOr(depth) {
    let left = parseAnd(depth + 1)
    while (matchOp('||')) {
      const right = parseAnd(depth + 1)
      left = left || right
    }
    return left
  }

  function parseAnd(depth) {
    let left = parseEquality(depth + 1)
    while (matchOp('&&')) {
      const right = parseEquality(depth + 1)
      left = left && right
    }
    return left
  }

  function parseEquality(depth) {
    let left = parseCompare(depth + 1)
    let op
    while ((op = matchOp('==', '!='))) {
      const right = parseCompare(depth + 1)
      left = op === '==' ? left == right : left != right // eslint-disable-line eqeqeq
    }
    return left
  }

  function parseCompare(depth) {
    let left = parseAdd(depth + 1)
    let op
    while ((op = matchOp('<', '<=', '>', '>='))) {
      const right = parseAdd(depth + 1)
      if (op === '<') left = left < right
      else if (op === '<=') left = left <= right
      else if (op === '>') left = left > right
      else left = left >= right
    }
    return left
  }

  function parseAdd(depth) {
    let left = parseMul(depth + 1)
    let op
    while ((op = matchOp('+', '-'))) {
      const right = parseMul(depth + 1)
      if (op === '+') {
        left = typeof left === 'string' || typeof right === 'string' ? String(left ?? '') + String(right ?? '') : toNum(left) + toNum(right)
      } else {
        left = toNum(left) - toNum(right)
      }
    }
    return left
  }

  function parseMul(depth) {
    let left = parsePow(depth + 1)
    let op
    while ((op = matchOp('*', '/', '%'))) {
      const right = parsePow(depth + 1)
      if (op === '*') left = toNum(left) * toNum(right)
      else if (op === '/') {
        const d = toNum(right)
        left = d === 0 ? 0 : toNum(left) / d
      } else {
        const d = toNum(right)
        left = d === 0 ? 0 : toNum(left) % d
      }
    }
    return left
  }

  function parsePow(depth) {
    const base = parseUnary(depth + 1)
    if (matchOp('**')) {
      return Math.pow(toNum(base), toNum(parsePow(depth + 1)))
    }
    return base
  }

  function parseUnary(depth) {
    const op = matchOp('!', '-', '+')
    if (op === '!') return !parseUnary(depth + 1)
    if (op === '-') return -toNum(parseUnary(depth + 1))
    if (op === '+') return +toNum(parseUnary(depth + 1))
    return parsePostfix(depth + 1)
  }

  function parsePostfix(depth) {
    let val = parsePrimary(depth + 1)
    while (pos < tokens.length) {
      if (matchOp('.')) {
        const propTok = eat()
        const key = String(propTok.value)
        if (BLOCKED_PROPS.has(key) || val == null) {
          val = undefined
        } else if (Array.isArray(val) && key === 'length') {
          val = val.length
        } else if (typeof val === 'string' && key === 'length') {
          val = val.length
        } else if (typeof val === 'object' && Object.prototype.hasOwnProperty.call(val, key)) {
          val = val[key]
        } else {
          val = undefined
        }
        continue
      }
      if (matchOp('[')) {
        const idx = parseTernary(depth + 1)
        eat(']')
        const key = String(idx)
        if (BLOCKED_PROPS.has(key) || val == null) {
          val = undefined
        } else if (Array.isArray(val) || (typeof val === 'object' && Object.prototype.hasOwnProperty.call(val, key))) {
          val = val[idx]
        } else {
          val = undefined
        }
        continue
      }
      break
    }
    return val
  }

  function parsePrimary(depth) {
    const tok = peek()
    if (!tok) return undefined
    if (tok.type === 'num' || tok.type === 'str' || tok.type === 'bool' || tok.type === 'null') {
      pos += 1
      return tok.value
    }
    if (tok.type === 'ident') {
      pos += 1
      if (peek()?.type === 'op' && peek().value === '(') {
        eat('(')
        const args = []
        if (!(peek()?.type === 'op' && peek().value === ')')) {
          do {
            args.push(parseTernary(depth + 1))
          } while (matchOp(','))
        }
        eat(')')
        const fn = Object.prototype.hasOwnProperty.call(SAFE_FUNCS, tok.value) ? SAFE_FUNCS[tok.value] : null
        return fn ? fn(...args) : undefined
      }
      if (BLOCKED_PROPS.has(tok.value)) return undefined
      if (state && Object.prototype.hasOwnProperty.call(state, tok.value)) {
        return state[tok.value]
      }
      return undefined
    }
    if (matchOp('(')) {
      const inner = parseTernary(depth + 1)
      eat(')')
      return inner
    }
    throw new Error(`Unexpected token: ${tok.value}`)
  }

  return parseTernary(0)
}

export function interpolateText(template, state) {
  if (template === null || template === undefined) return ''
  if (typeof template !== 'string') return String(template)
  if (!template.includes('{{')) return template
  return template.replace(/\{\{([\s\S]*?)\}\}/g, (raw, expr) => {
    try {
      const result = evaluateExpression(expr, state)
      return result === undefined || result === null ? '' : String(result)
    } catch {
      return raw
    }
  })
}

export function evaluateValue(raw, state) {
  if (typeof raw !== 'string') return raw
  const trimmed = raw.trim()
  const exact = /^\{\{([\s\S]*?)\}\}$/.exec(trimmed)
  if (exact) {
    try {
      return evaluateExpression(exact[1], state)
    } catch {
      return raw
    }
  }
  return interpolateText(raw, state)
}

export function isNodeVisible(node, state) {
  if (node?.visible === undefined || node?.visible === null) return true
  if (typeof node.visible === 'boolean') return node.visible
  const val = evaluateValue(node.visible, state)
  if (typeof val === 'string') {
    const low = val.trim().toLowerCase()
    return low !== '' && low !== 'false' && low !== '0'
  }
  return Boolean(val)
}

// ─── Word-Level LCS Diff Helper ──────────────────────────────────────────────

export function computeWordDiff(beforeText, afterText) {
  const a = String(beforeText ?? '').split(/(\s+)/).filter(Boolean)
  const b = String(afterText ?? '').split(/(\s+)/).filter(Boolean)
  if (a.length * b.length > 250000) {
    return [
      { kind: 'removed', text: String(beforeText ?? '') },
      { kind: 'added', text: String(afterText ?? '') }
    ]
  }
  const m = a.length
  const n = b.length
  const dp = Array.from({ length: m + 1 }, () => new Int32Array(n + 1))
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
    }
  }
  const ops = []
  let i = 0
  let j = 0
  const push = (kind, text) => {
    const prev = ops[ops.length - 1]
    if (prev && prev.kind === kind) prev.text += text
    else ops.push({ kind, text })
  }
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      push('same', a[i])
      i += 1
      j += 1
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      push('removed', a[i])
      i += 1
    } else {
      push('added', b[j])
      j += 1
    }
  }
  while (i < m) push('removed', a[i++])
  while (j < n) push('added', b[j++])
  return ops
}

// ─── Spec Extraction & Decoding Helpers ──────────────────────────────────────

export function extractSpecFromToolResult(result) {
  let payload = result
  if (typeof payload === 'string' && payload.trimStart().startsWith('{')) {
    try {
      payload = JSON.parse(payload)
    } catch {
      return null
    }
  }
  if (!payload || typeof payload !== 'object') return null
  if (payload.spec && typeof payload.spec === 'object' && payload.spec.root) {
    return payload.spec
  }
  if (payload.root && typeof payload.root === 'object') {
    return payload
  }
  return null
}

export function decodeDataUrlJson(url) {
  if (typeof url !== 'string' || !url.startsWith('data:')) return null
  const comma = url.indexOf(',')
  if (comma === -1) return null
  const header = url.slice(5, comma)
  const body = url.slice(comma + 1)
  try {
    let text
    if (header.includes(';base64')) {
      const binary = atob(body)
      const bytes = Uint8Array.from(binary, c => c.charCodeAt(0))
      text = new TextDecoder('utf-8').decode(bytes)
    } else {
      text = decodeURIComponent(body)
    }
    const parsed = JSON.parse(text)
    return parsed && typeof parsed === 'object' && parsed.root ? parsed : null
  } catch {
    return null
  }
}

// ─── Theme & Styling Tokens (Hermes-native CSS vars) ─────────────────────────

const TONE_COLOR = {
  default: 'var(--ui-text-primary, inherit)',
  muted: 'var(--ui-text-secondary, #71717a)',
  accent: 'var(--ui-accent, #6366f1)',
  info: '#3b82f6',
  success: '#16a34a',
  warning: '#d97706',
  danger: '#dc2626'
}

const TONE_BG = {
  default: 'var(--ui-bg-editor, rgba(127, 127, 127, 0.06))',
  muted: 'rgba(127, 127, 127, 0.08)',
  accent: 'color-mix(in srgb, var(--ui-accent, #6366f1) 12%, transparent)',
  info: 'rgba(59, 130, 246, 0.11)',
  success: 'rgba(22, 163, 74, 0.12)',
  warning: 'rgba(217, 119, 6, 0.12)',
  danger: 'rgba(220, 38, 38, 0.12)'
}

const CHART_PALETTE = [
  'var(--ui-accent, #6366f1)',
  '#0ea5e9',
  '#10b981',
  '#f59e0b',
  '#ec4899',
  '#8b5cf6',
  '#14b8a6',
  '#ef4444'
]

const SHELL_STYLE = {
  background: 'var(--ui-widget-surface-background, var(--ui-bg-editor, rgba(127,127,127,0.06)))',
  border: '1px solid var(--ui-stroke-secondary, rgba(127,127,127,0.22))',
  borderRadius: '14px',
  padding: '14px 16px',
  margin: '10px 0',
  maxWidth: '820px',
  width: '100%',
  color: 'var(--ui-text-primary, inherit)',
  fontSize: 'var(--conversation-text-font-size, 0.92rem)',
  lineHeight: 1.5,
  boxSizing: 'border-box'
}

// ─── Primitive Component Renderers ───────────────────────────────────────────

function renderCardNode(node, runtime) {
  const tone = node.tone || 'default'
  const borderColor = tone === 'default' ? 'var(--ui-stroke-secondary, rgba(127,127,127,0.2))' : TONE_COLOR[tone]
  return jsxs('div', {
    style: {
      background: tone === 'default' ? 'rgba(127,127,127,0.04)' : TONE_BG[tone],
      border: `1px solid ${borderColor}`,
      borderRadius: '10px',
      padding: '12px 14px',
      display: 'flex',
      flexDirection: 'column',
      gap: '8px',
      minWidth: 0
    },
    children: [
      (node.title || node.subtitle || node.badge) &&
        jsxs('div', {
          style: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '8px' },
          children: [
            jsxs('div', {
              style: { minWidth: 0 },
              children: [
                node.title &&
                  jsx('div', {
                    style: { fontWeight: 600, fontSize: '0.95em' },
                    children: interpolateText(node.title, runtime.state)
                  }),
                node.subtitle &&
                  jsx('div', {
                    style: { fontSize: '0.82em', color: TONE_COLOR.muted, marginTop: '2px' },
                    children: interpolateText(node.subtitle, runtime.state)
                  })
              ]
            }),
            node.badge &&
              jsx('span', {
                style: {
                  fontSize: '0.72em',
                  fontWeight: 600,
                  padding: '2px 8px',
                  borderRadius: '999px',
                  background: TONE_BG[tone === 'default' ? 'accent' : tone],
                  color: TONE_COLOR[tone === 'default' ? 'accent' : tone],
                  whiteSpace: 'nowrap'
                },
                children: interpolateText(node.badge, runtime.state)
              })
          ]
        }),
      ...(node.children || []).map((child, idx) => renderNode(child, runtime, idx))
    ]
  })
}

function TabsNode({ node, runtime }) {
  const tabs = node.tabs || []
  const [localTab, setLocalTab] = useState(tabs[0]?.id ?? '')
  const activeId = node.bind ? String(runtime.state[node.bind] ?? tabs[0]?.id ?? '') : localTab
  const selectTab = id => {
    if (node.bind) runtime.setStateValue(node.bind, id)
    else setLocalTab(id)
  }
  const active = tabs.find(t => t.id === activeId) || tabs[0]
  return jsxs('div', {
    style: { display: 'flex', flexDirection: 'column', gap: '10px' },
    children: [
      jsx('div', {
        style: {
          display: 'inline-flex',
          flexWrap: 'wrap',
          gap: '4px',
          padding: '3px',
          borderRadius: '8px',
          background: 'rgba(127,127,127,0.1)',
          alignSelf: 'flex-start'
        },
        children: tabs.map(tab => {
          const isCurrent = tab.id === active?.id
          return jsx(
            'button',
            {
              type: 'button',
              onClick: () => selectTab(tab.id),
              style: {
                border: 'none',
                borderRadius: '6px',
                padding: '4px 10px',
                fontSize: '0.82em',
                fontWeight: isCurrent ? 600 : 500,
                cursor: 'pointer',
                background: isCurrent ? 'var(--ui-bg-editor, #fff)' : 'transparent',
                color: isCurrent ? 'var(--ui-text-primary, inherit)' : TONE_COLOR.muted,
                boxShadow: isCurrent ? '0 1px 2px rgba(0,0,0,0.08)' : 'none'
              },
              children: interpolateText(tab.label, runtime.state)
            },
            tab.id
          )
        })
      }),
      active &&
        jsx('div', {
          style: { display: 'flex', flexDirection: 'column', gap: '8px' },
          children: (active.children || []).map((child, idx) => renderNode(child, runtime, idx))
        })
    ]
  })
}

function TableNode({ node, runtime }) {
  const [sortKey, setSortKey] = useState(null)
  const [sortDir, setSortDir] = useState('asc')
  const [query, setQuery] = useState('')
  const columns = node.columns || []

  const resolvedRows = useMemo(() => {
    const raw = (node.rows || []).map(row => {
      const next = {}
      for (const col of columns) {
        const val = row[col.key]
        next[col.key] = typeof val === 'string' ? interpolateText(val, runtime.state) : val
      }
      return next
    })
    const q = query.trim().toLowerCase()
    const filtered = q
      ? raw.filter(row => columns.some(col => String(row[col.key] ?? '').toLowerCase().includes(q)))
      : raw
    if (!sortKey) return filtered
    return [...filtered].sort((a, b) => {
      const av = a[sortKey]
      const bv = b[sortKey]
      const an = Number(String(av ?? '').replace(/[^0-9.-]/g, ''))
      const bn = Number(String(bv ?? '').replace(/[^0-9.-]/g, ''))
      const cmp = Number.isFinite(an) && Number.isFinite(bn) && String(av).trim() !== '' && String(bv).trim() !== ''
        ? an - bn
        : String(av ?? '').localeCompare(String(bv ?? ''))
      return sortDir === 'asc' ? cmp : -cmp
    })
  }, [columns, node.rows, query, runtime.state, sortDir, sortKey])

  const toggleSort = key => {
    if (!node.sortable) return
    if (sortKey === key) setSortDir(d => (d === 'asc' ? 'desc' : 'asc'))
    else {
      setSortKey(key)
      setSortDir('asc')
    }
  }

  const pad = node.compact ? '5px 8px' : '8px 10px'
  return jsxs('div', {
    style: { display: 'flex', flexDirection: 'column', gap: '8px', minWidth: 0 },
    children: [
      node.searchable &&
        jsx('input', {
          type: 'text',
          value: query,
          onChange: ev => setQuery(ev.target.value),
          placeholder: 'Filter rows…',
          style: {
            width: '100%',
            maxWidth: '260px',
            padding: '5px 10px',
            borderRadius: '7px',
            border: '1px solid var(--ui-stroke-secondary, rgba(127,127,127,0.28))',
            background: 'transparent',
            color: 'inherit',
            fontSize: '0.84em'
          }
        }),
      jsx('div', {
        style: {
          overflowX: 'auto',
          borderRadius: '8px',
          border: '1px solid var(--ui-stroke-secondary, rgba(127,127,127,0.2))'
        },
        children: jsxs('table', {
          style: { width: '100%', borderCollapse: 'collapse', fontSize: '0.86em' },
          children: [
            jsx('thead', {
              children: jsx('tr', {
                style: { background: 'rgba(127,127,127,0.07)' },
                children: columns.map(col =>
                  jsx(
                    'th',
                    {
                      onClick: () => toggleSort(col.key),
                      style: {
                        textAlign: col.align || 'left',
                        padding: pad,
                        fontWeight: 600,
                        color: TONE_COLOR.muted,
                        cursor: node.sortable ? 'pointer' : 'default',
                        userSelect: 'none',
                        whiteSpace: 'nowrap',
                        borderBottom: '1px solid var(--ui-stroke-secondary, rgba(127,127,127,0.2))'
                      },
                      children: `${col.label}${sortKey === col.key ? (sortDir === 'asc' ? ' ▲' : ' ▼') : ''}`
                    },
                    col.key
                  )
                )
              })
            }),
            jsx('tbody', {
              children: resolvedRows.length
                ? resolvedRows.map((row, rIdx) =>
                    jsx(
                      'tr',
                      {
                        style: {
                          borderBottom:
                            rIdx < resolvedRows.length - 1
                              ? '1px solid var(--ui-stroke-secondary, rgba(127,127,127,0.12))'
                              : 'none'
                        },
                        children: columns.map(col =>
                          jsx(
                            'td',
                            {
                              style: {
                                textAlign: col.align || 'left',
                                padding: pad,
                                fontVariantNumeric: col.align === 'right' ? 'tabular-nums' : undefined
                              },
                              children: row[col.key] === null || row[col.key] === undefined ? '' : String(row[col.key])
                            },
                            col.key
                          )
                        )
                      },
                      rIdx
                    )
                  )
                : jsx('tr', {
                    children: jsx('td', {
                      colSpan: columns.length,
                      style: { padding: '12px', textAlign: 'center', color: TONE_COLOR.muted },
                      children: 'No matching rows'
                    })
                  })
            })
          ]
        })
      })
    ]
  })
}

function ChartNode({ node, runtime }) {
  const points = (node.data || []).map((pt, idx) => ({
    label: interpolateText(pt.label, runtime.state),
    value: toNum(evaluateValue(pt.value, runtime.state), 0),
    color: pt.color || CHART_PALETTE[idx % CHART_PALETTE.length],
    detail: pt.detail ? interpolateText(pt.detail, runtime.state) : ''
  }))
  const [hovered, setHovered] = useState(null)
  const boundIdx = node.bind ? Number(runtime.state[node.bind]) : null
  const activeIdx =
    hovered !== null
      ? hovered
      : Number.isInteger(boundIdx) && boundIdx >= 0 && boundIdx < points.length
        ? boundIdx
        : points.length - 1
  const active = points[activeIdx]
  const unit = node.unit || ''

  const selectPoint = idx => {
    setHovered(idx)
    if (node.bind) runtime.setStateValue(node.bind, idx)
  }

  const maxVal = Math.max(...points.map(p => Math.abs(p.value)), 1)
  const minVal = Math.min(...points.map(p => p.value), 0)
  const chartType = node.chartType || 'bar'
  const height = node.height || 190

  let graphic = null
  if (chartType === 'bar') {
    graphic = jsx('div', {
      style: {
        display: 'grid',
        gridTemplateColumns: `repeat(${Math.max(1, points.length)}, minmax(0, 1fr))`,
        alignItems: 'end',
        gap: '8px',
        height: `${height}px`,
        paddingTop: '16px'
      },
      children: points.map((pt, idx) => {
        const pct = Math.max(4, Math.round((Math.max(0, pt.value) / maxVal) * 100))
        const isSel = idx === activeIdx
        return jsxs(
          'button',
          {
            type: 'button',
            onMouseEnter: () => setHovered(idx),
            onMouseLeave: () => setHovered(null),
            onClick: () => selectPoint(idx),
            style: {
              border: 'none',
              background: 'transparent',
              padding: 0,
              cursor: 'pointer',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'flex-end',
              height: '100%',
              gap: '6px',
              color: 'inherit'
            },
            children: [
              jsx('span', {
                style: {
                  fontSize: '0.72em',
                  fontVariantNumeric: 'tabular-nums',
                  color: isSel ? 'var(--ui-text-primary, inherit)' : TONE_COLOR.muted,
                  fontWeight: isSel ? 600 : 400
                },
                children: `${pt.value}${unit}`
              }),
              jsx('span', {
                style: {
                  width: '100%',
                  maxWidth: '48px',
                  height: `${pct}%`,
                  minHeight: '6px',
                  borderRadius: '6px 6px 2px 2px',
                  background: pt.color,
                  opacity: isSel ? 1 : 0.72,
                  transition: 'height 180ms ease, opacity 140ms ease'
                }
              }),
              jsx('span', {
                style: {
                  fontSize: '0.74em',
                  color: isSel ? 'var(--ui-text-primary, inherit)' : TONE_COLOR.muted,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  maxWidth: '100%'
                },
                children: pt.label
              })
            ]
          },
          `${pt.label}-${idx}`
        )
      })
    })
  } else if (chartType === 'donut') {
    const total = points.reduce((acc, p) => acc + Math.max(0, p.value), 0) || 1
    let offset = 0
    const r = 46
    const circ = 2 * Math.PI * r
    graphic = jsxs('div', {
      style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '18px' },
      children: [
        jsxs('svg', {
          viewBox: '0 0 120 120',
          width: 132,
          height: 132,
          style: { flexShrink: 0 },
          children: [
            points.map((pt, idx) => {
              const frac = Math.max(0, pt.value) / total
              const dash = frac * circ
              const seg = jsx(
                'circle',
                {
                  cx: 60,
                  cy: 60,
                  r,
                  fill: 'none',
                  stroke: pt.color,
                  strokeWidth: idx === activeIdx ? 17 : 13,
                  strokeDasharray: `${dash} ${circ - dash}`,
                  strokeDashoffset: -offset,
                  transform: 'rotate(-90 60 60)',
                  style: { cursor: 'pointer', transition: 'stroke-width 140ms ease' },
                  onMouseEnter: () => setHovered(idx),
                  onClick: () => selectPoint(idx)
                },
                idx
              )
              offset += dash
              return seg
            }),
            jsx('text', {
              x: 60,
              y: 64,
              textAnchor: 'middle',
              fill: 'currentColor',
              fontSize: '13',
              fontWeight: '600',
              children: active ? `${Math.round((Math.max(0, active.value) / total) * 100)}%` : ''
            })
          ]
        }),
        jsx('div', {
          style: { display: 'flex', flexDirection: 'column', gap: '6px', flex: 1, minWidth: '140px' },
          children: points.map((pt, idx) =>
            jsxs(
              'button',
              {
                type: 'button',
                onClick: () => selectPoint(idx),
                onMouseEnter: () => setHovered(idx),
                style: {
                  border: 'none',
                  background: idx === activeIdx ? 'rgba(127,127,127,0.1)' : 'transparent',
                  borderRadius: '6px',
                  padding: '4px 8px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '8px',
                  cursor: 'pointer',
                  color: 'inherit',
                  fontSize: '0.84em'
                },
                children: [
                  jsxs('span', {
                    style: { display: 'flex', alignItems: 'center', gap: '7px' },
                    children: [
                      jsx('span', {
                        style: { width: '9px', height: '9px', borderRadius: '999px', background: pt.color }
                      }),
                      pt.label
                    ]
                  }),
                  jsx('span', {
                    style: { fontVariantNumeric: 'tabular-nums', fontWeight: 600 },
                    children: `${pt.value}${unit}`
                  })
                ]
              },
              idx
            )
          )
        })
      ]
    })
  } else {
    // Line / area SVG chart
    const vbW = 480
    const vbH = height
    const padX = 24
    const padY = 18
    const spanY = Math.max(maxVal - minVal, 1e-6)
    const coords = points.map((pt, idx) => ({
      x: points.length === 1 ? vbW / 2 : padX + (idx / (points.length - 1)) * (vbW - padX * 2),
      y: padY + (1 - (pt.value - minVal) / spanY) * (vbH - padY * 2 - 18)
    }))
    const lineD = coords.map((c, idx) => `${idx === 0 ? 'M' : 'L'} ${c.x.toFixed(1)} ${c.y.toFixed(1)}`).join(' ')
    const baseY = vbH - 22
    const areaD = coords.length
      ? `${lineD} L ${coords[coords.length - 1].x.toFixed(1)} ${baseY} L ${coords[0].x.toFixed(1)} ${baseY} Z`
      : ''
    const accent = points[0]?.color || CHART_PALETTE[0]
    graphic = jsxs('svg', {
      viewBox: `0 0 ${vbW} ${vbH}`,
      style: { width: '100%', height: `${height}px`, display: 'block', overflow: 'visible' },
      children: [
        chartType === 'area' && areaD && jsx('path', { d: areaD, fill: accent, opacity: 0.16 }),
        lineD && jsx('path', { d: lineD, fill: 'none', stroke: accent, strokeWidth: 2.5, strokeLinecap: 'round', strokeLinejoin: 'round' }),
        coords.map((c, idx) =>
          jsxs(
            'g',
            {
              style: { cursor: 'pointer' },
              onMouseEnter: () => setHovered(idx),
              onClick: () => selectPoint(idx),
              children: [
                jsx('circle', {
                  cx: c.x,
                  cy: c.y,
                  r: idx === activeIdx ? 6 : 4,
                  fill: accent,
                  stroke: 'var(--ui-bg-editor, #fff)',
                  strokeWidth: 2
                }),
                jsx('text', {
                  x: c.x,
                  y: vbH - 4,
                  textAnchor: 'middle',
                  fill: 'currentColor',
                  opacity: idx === activeIdx ? 0.95 : 0.55,
                  fontSize: '10',
                  children: points[idx].label
                })
              ]
            },
            idx
          )
        )
      ]
    })
  }

  return jsxs('div', {
    style: {
      display: 'flex',
      flexDirection: 'column',
      gap: '8px',
      padding: '10px 12px',
      borderRadius: '10px',
      border: '1px solid var(--ui-stroke-secondary, rgba(127,127,127,0.18))'
    },
    children: [
      jsxs('div', {
        style: { display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: '8px', flexWrap: 'wrap' },
        children: [
          node.title && jsx('span', { style: { fontWeight: 600, fontSize: '0.9em' }, children: interpolateText(node.title, runtime.state) }),
          active &&
            jsx('span', {
              style: { fontSize: '0.82em', color: TONE_COLOR.muted, fontVariantNumeric: 'tabular-nums' },
              children: `${active.label}: ${active.value}${unit}${active.detail ? ` · ${active.detail}` : ''}`
            })
        ]
      }),
      graphic
    ]
  })
}

function DiffNode({ node, runtime }) {
  const [view, setView] = useState('unified')
  const before = interpolateText(node.before, runtime.state)
  const after = interpolateText(node.after, runtime.state)
  const ops = useMemo(() => computeWordDiff(before, after), [before, after])

  return jsxs('div', {
    style: {
      display: 'flex',
      flexDirection: 'column',
      gap: '8px',
      padding: '10px 12px',
      borderRadius: '10px',
      border: '1px solid var(--ui-stroke-secondary, rgba(127,127,127,0.2))'
    },
    children: [
      jsxs('div', {
        style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' },
        children: [
          jsx('span', {
            style: { fontWeight: 600, fontSize: '0.88em' },
            children: interpolateText(node.title || 'Changes', runtime.state)
          }),
          jsx('div', {
            style: { display: 'inline-flex', gap: '4px', padding: '2px', borderRadius: '6px', background: 'rgba(127,127,127,0.1)' },
            children: ['unified', 'split'].map(mode =>
              jsx(
                'button',
                {
                  type: 'button',
                  onClick: () => setView(mode),
                  style: {
                    border: 'none',
                    borderRadius: '5px',
                    padding: '3px 8px',
                    fontSize: '0.76em',
                    cursor: 'pointer',
                    background: view === mode ? 'var(--ui-bg-editor, #fff)' : 'transparent',
                    color: view === mode ? 'var(--ui-text-primary, inherit)' : TONE_COLOR.muted,
                    fontWeight: view === mode ? 600 : 400
                  },
                  children: mode === 'unified' ? 'Diff' : 'Side by side'
                },
                mode
              )
            )
          })
        ]
      }),
      view === 'unified'
        ? jsx('div', {
            style: { lineHeight: 1.65, whiteSpace: 'pre-wrap', fontSize: '0.9em' },
            children: ops.map((op, idx) => {
              if (op.kind === 'removed') {
                return jsx(
                  'del',
                  {
                    style: {
                      background: 'rgba(220, 38, 38, 0.16)',
                      color: '#dc2626',
                      borderRadius: '3px',
                      padding: '0 2px',
                      textDecoration: 'line-through'
                    },
                    children: op.text
                  },
                  idx
                )
              }
              if (op.kind === 'added') {
                return jsx(
                  'ins',
                  {
                    style: {
                      background: 'rgba(22, 163, 74, 0.16)',
                      color: '#16a34a',
                      borderRadius: '3px',
                      padding: '0 2px',
                      textDecoration: 'none'
                    },
                    children: op.text
                  },
                  idx
                )
              }
              return jsx('span', { children: op.text }, idx)
            })
          })
        : jsxs('div', {
            style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '10px' },
            children: [
              jsxs('div', {
                style: { padding: '8px 10px', borderRadius: '8px', background: 'rgba(220,38,38,0.06)' },
                children: [
                  jsx('div', { style: { fontSize: '0.75em', fontWeight: 600, color: '#dc2626', marginBottom: '4px' }, children: node.beforeLabel || 'Original' }),
                  jsx('div', { style: { whiteSpace: 'pre-wrap', fontSize: '0.88em' }, children: before })
                ]
              }),
              jsxs('div', {
                style: { padding: '8px 10px', borderRadius: '8px', background: 'rgba(22,163,74,0.06)' },
                children: [
                  jsx('div', { style: { fontSize: '0.75em', fontWeight: 600, color: '#16a34a', marginBottom: '4px' }, children: node.afterLabel || 'Revised' }),
                  jsx('div', { style: { whiteSpace: 'pre-wrap', fontSize: '0.88em' }, children: after })
                ]
              })
            ]
          })
    ]
  })
}

function TimelineNode({ node, runtime }) {
  const steps = node.steps || []
  const boundIdx = node.bind ? Number(runtime.state[node.bind]) : null
  const interactive = Boolean(node.bind)

  return jsx('div', {
    style: { display: 'flex', flexDirection: 'column', gap: '8px' },
    children: steps.map((step, idx) => {
      const status = interactive
        ? idx < boundIdx
          ? 'done'
          : idx === boundIdx
            ? 'active'
            : 'upcoming'
        : step.status || 'upcoming'
      const dotColor =
        status === 'done'
          ? TONE_COLOR.success
          : status === 'active'
            ? TONE_COLOR.accent
            : 'var(--ui-stroke-secondary, rgba(127,127,127,0.35))'
      return jsxs(
        'div',
        {
          onClick: interactive ? () => runtime.setStateValue(node.bind, idx) : undefined,
          style: {
            display: 'flex',
            gap: '10px',
            alignItems: 'flex-start',
            cursor: interactive ? 'pointer' : 'default',
            padding: '6px 8px',
            borderRadius: '8px',
            background: status === 'active' ? TONE_BG.accent : 'transparent'
          },
          children: [
            jsx('span', {
              style: {
                width: '20px',
                height: '20px',
                borderRadius: '999px',
                background: dotColor,
                color: status === 'upcoming' ? 'var(--ui-text-primary, inherit)' : '#fff',
                fontSize: '0.72em',
                fontWeight: 700,
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                flexShrink: 0,
                marginTop: '1px'
              },
              children: status === 'done' ? '✓' : String(idx + 1)
            }),
            jsxs('div', {
              style: { minWidth: 0, flex: 1 },
              children: [
                jsxs('div', {
                  style: { display: 'flex', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' },
                  children: [
                    jsx('span', { style: { fontWeight: 600, fontSize: '0.9em' }, children: interpolateText(step.title, runtime.state) }),
                    step.subtitle &&
                      jsx('span', { style: { fontSize: '0.78em', color: TONE_COLOR.muted }, children: interpolateText(step.subtitle, runtime.state) })
                  ]
                }),
                step.detail &&
                  jsx('div', {
                    style: { fontSize: '0.84em', color: TONE_COLOR.muted, marginTop: '2px' },
                    children: interpolateText(step.detail, runtime.state)
                  })
              ]
            })
          ]
        },
        idx
      )
    })
  })
}

function HtmlSandboxNode({ node, runtime }) {
  const iframeRef = useRef(null)
  const [height, setHeight] = useState(node.height || 320)
  const lastSendRef = useRef(0)

  const syncTheme = useCallback(() => {
    const win = iframeRef.current?.contentWindow
    if (!win || typeof document === 'undefined' || typeof getComputedStyle !== 'function') return
    const cs = getComputedStyle(document.documentElement)
    const fg = cs.getPropertyValue('--ui-text-primary').trim() || cs.getPropertyValue('--foreground').trim()
    const muted = cs.getPropertyValue('--ui-text-secondary').trim() || cs.getPropertyValue('--muted-foreground').trim()
    const card = cs.getPropertyValue('--ui-bg-editor').trim() || cs.getPropertyValue('--card').trim()
    const border = cs.getPropertyValue('--ui-stroke-secondary').trim() || cs.getPropertyValue('--border').trim()
    const accent = cs.getPropertyValue('--ui-accent').trim() || cs.getPropertyValue('--accent').trim()
    const isDark = document.documentElement.classList.contains('dark')
    win.postMessage(
      {
        __hermesIuiTheme: true,
        frameId: node.frameId,
        scheme: isDark ? 'dark' : 'light',
        vars: { '--fg': fg, '--muted': muted, '--card': card, '--border': border, '--accent': accent }
      },
      '*'
    )
  }, [node.frameId])

  useEffect(() => {
    const onMessage = ev => {
      const data = ev.data
      if (!data || !data.__hermesIui || data.frameId !== node.frameId) return
      if (data.kind === 'ready') {
        syncTheme()
      } else if (data.kind === 'height' && typeof data.height === 'number') {
        setHeight(Math.max(120, Math.min(1400, Math.ceil(data.height))))
      } else if (data.kind === 'send' && typeof data.prompt === 'string') {
        const now = Date.now()
        if (now - lastSendRef.current < 900) return
        lastSendRef.current = now
        const trimmed = data.prompt.trim().slice(0, MAX_SEND_LENGTH)
        if (trimmed) runtime.sendPrompt(trimmed)
      }
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [node.frameId, runtime, syncTheme])

  return jsx('iframe', {
    ref: iframeRef,
    title: node.title || 'Interactive Widget',
    sandbox: 'allow-scripts',
    srcDoc: node.sandboxHtml,
    onLoad: syncTheme,
    style: {
      width: '100%',
      height: `${height}px`,
      border: '1px solid var(--ui-stroke-secondary, rgba(127,127,127,0.18))',
      borderRadius: '10px',
      background: 'transparent',
      display: 'block'
    }
  })
}

function renderNode(node, runtime, key) {
  if (!node || typeof node !== 'object' || !isNodeVisible(node, runtime.state)) {
    return null
  }
  const type = node.type

  if (type === 'stack') {
    const isRow = node.direction === 'horizontal'
    return jsx(
      'div',
      {
        style: {
          display: 'flex',
          flexDirection: isRow ? 'row' : 'column',
          flexWrap: isRow && node.wrap ? 'wrap' : 'nowrap',
          alignItems: node.align || 'stretch',
          gap: `${node.gap ?? 10}px`,
          minWidth: 0
        },
        children: (node.children || []).map((child, idx) => renderNode(child, runtime, idx))
      },
      key
    )
  }

  if (type === 'grid') {
    const cols = Math.max(1, Math.min(4, Number(node.columns) || 2))
    const minCol = cols >= 3 ? 160 : 210
    return jsx(
      'div',
      {
        style: {
          display: 'grid',
          gridTemplateColumns: `repeat(auto-fit, minmax(${minCol}px, 1fr))`,
          gap: `${node.gap ?? 10}px`,
          minWidth: 0
        },
        children: (node.children || []).map((child, idx) => renderNode(child, runtime, idx))
      },
      key
    )
  }

  if (type === 'card') return jsx(Fragment, { children: renderCardNode(node, runtime) }, key)
  if (type === 'tabs') return jsx(TabsNode, { node, runtime }, key)
  if (type === 'divider') {
    return jsx('hr', { style: { border: 'none', borderTop: '1px solid var(--ui-stroke-secondary, rgba(127,127,127,0.2))', margin: '2px 0' } }, key)
  }

  if (type === 'heading') {
    const sizes = { 1: '1.15em', 2: '1.0em', 3: '0.9em' }
    return jsx(
      'div',
      {
        style: { fontWeight: 700, fontSize: sizes[node.level] || sizes[2], letterSpacing: '-0.01em' },
        children: interpolateText(node.text, runtime.state)
      },
      key
    )
  }

  if (type === 'text') {
    const sizes = { sm: '0.82em', md: '0.92em', lg: '1.05em' }
    return jsx(
      'div',
      {
        style: {
          fontSize: sizes[node.size] || sizes.md,
          color: TONE_COLOR[node.tone || 'default'],
          fontFamily: node.mono ? 'ui-monospace, SFMono-Regular, Menlo, monospace' : undefined,
          whiteSpace: 'pre-wrap'
        },
        children: interpolateText(node.content, runtime.state)
      },
      key
    )
  }

  if (type === 'callout') {
    const tone = node.tone || 'info'
    return jsxs(
      'div',
      {
        style: {
          padding: '10px 12px',
          borderRadius: '8px',
          background: TONE_BG[tone] || TONE_BG.info,
          borderLeft: `3px solid ${TONE_COLOR[tone] || TONE_COLOR.info}`,
          display: 'flex',
          flexDirection: 'column',
          gap: '3px'
        },
        children: [
          node.title &&
            jsx('div', {
              style: { fontWeight: 600, fontSize: '0.88em', color: TONE_COLOR[tone] || TONE_COLOR.info },
              children: interpolateText(node.title, runtime.state)
            }),
          jsx('div', {
            style: { fontSize: '0.88em', whiteSpace: 'pre-wrap' },
            children: interpolateText(node.content, runtime.state)
          })
        ]
      },
      key
    )
  }

  if (type === 'badge') {
    const tone = node.tone || 'accent'
    return jsx(
      'span',
      {
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          alignSelf: 'flex-start',
          padding: '2px 8px',
          borderRadius: '999px',
          fontSize: '0.76em',
          fontWeight: 600,
          background: TONE_BG[tone] || TONE_BG.accent,
          color: TONE_COLOR[tone] || TONE_COLOR.accent
        },
        children: interpolateText(node.label, runtime.state)
      },
      key
    )
  }

  if (type === 'kv') {
    return jsx(
      'div',
      {
        style: { display: 'flex', flexDirection: 'column', gap: '6px' },
        children: (node.items || []).map((item, idx) =>
          jsxs(
            'div',
            {
              style: {
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'baseline',
                gap: '12px',
                paddingBottom: idx < node.items.length - 1 ? '6px' : 0,
                borderBottom:
                  idx < node.items.length - 1
                    ? '1px dashed var(--ui-stroke-secondary, rgba(127,127,127,0.18))'
                    : 'none'
              },
              children: [
                jsx('span', { style: { fontSize: '0.86em', color: TONE_COLOR.muted }, children: interpolateText(item.label, runtime.state) }),
                jsx('span', {
                  style: {
                    fontSize: '0.9em',
                    fontWeight: 600,
                    fontVariantNumeric: 'tabular-nums',
                    color: TONE_COLOR[item.tone || 'default']
                  },
                  children: interpolateText(item.value, runtime.state)
                })
              ]
            },
            idx
          )
        )
      },
      key
    )
  }

  if (type === 'metric') {
    return jsxs(
      'div',
      {
        style: {
          padding: '10px 12px',
          borderRadius: '10px',
          background: 'rgba(127,127,127,0.06)',
          display: 'flex',
          flexDirection: 'column',
          gap: '3px',
          minWidth: 0
        },
        children: [
          jsx('span', { style: { fontSize: '0.76em', color: TONE_COLOR.muted }, children: interpolateText(node.label, runtime.state) }),
          jsx('span', {
            style: { fontSize: '1.35em', fontWeight: 700, fontVariantNumeric: 'tabular-nums', letterSpacing: '-0.02em' },
            children: interpolateText(node.value, runtime.state)
          }),
          (node.delta || node.hint) &&
            jsxs('div', {
              style: { display: 'flex', gap: '8px', alignItems: 'center', fontSize: '0.78em' },
              children: [
                node.delta &&
                  jsx('span', {
                    style: { fontWeight: 600, color: TONE_COLOR[node.deltaTone || 'default'] },
                    children: interpolateText(node.delta, runtime.state)
                  }),
                node.hint && jsx('span', { style: { color: TONE_COLOR.muted }, children: interpolateText(node.hint, runtime.state) })
              ]
            })
        ]
      },
      key
    )
  }

  if (type === 'progress') {
    const val = toNum(evaluateValue(node.value, runtime.state), 0)
    const max = Math.max(1e-6, toNum(evaluateValue(node.max, runtime.state), 100))
    const pct = Math.max(0, Math.min(100, (val / max) * 100))
    return jsxs(
      'div',
      {
        style: { display: 'flex', flexDirection: 'column', gap: '5px' },
        children: [
          (node.label || node.showValue) &&
            jsxs('div', {
              style: { display: 'flex', justifyContent: 'space-between', fontSize: '0.82em' },
              children: [
                jsx('span', { style: { color: TONE_COLOR.muted }, children: interpolateText(node.label, runtime.state) }),
                node.showValue &&
                  jsx('span', {
                    style: { fontWeight: 600, fontVariantNumeric: 'tabular-nums' },
                    children: `${Math.round(pct)}%`
                  })
              ]
            }),
          jsx('div', {
            style: { height: '7px', borderRadius: '999px', background: 'rgba(127,127,127,0.16)', overflow: 'hidden' },
            children: jsx('div', {
              style: {
                width: `${pct}%`,
                height: '100%',
                borderRadius: '999px',
                background: TONE_COLOR[node.tone || 'accent'],
                transition: 'width 180ms ease'
              }
            })
          })
        ]
      },
      key
    )
  }

  if (type === 'table') return jsx(TableNode, { node, runtime }, key)
  if (type === 'chart') return jsx(ChartNode, { node, runtime }, key)
  if (type === 'diff') return jsx(DiffNode, { node, runtime }, key)
  if (type === 'timeline') return jsx(TimelineNode, { node, runtime }, key)
  if (type === 'html') return jsx(HtmlSandboxNode, { node, runtime }, key)

  if (type === 'slider') {
    const current = toNum(runtime.state[node.bind], node.min)
    return jsxs(
      'label',
      {
        style: { display: 'flex', flexDirection: 'column', gap: '5px' },
        children: [
          jsxs('div', {
            style: { display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', fontSize: '0.84em' },
            children: [
              jsx('span', { style: { color: TONE_COLOR.muted }, children: interpolateText(node.label, runtime.state) }),
              node.showValue &&
                jsx('span', {
                  style: { fontWeight: 600, fontVariantNumeric: 'tabular-nums' },
                  children: `${current}${node.unit || ''}`
                })
            ]
          }),
          jsx('input', {
            type: 'range',
            min: node.min,
            max: node.max,
            step: node.step,
            value: current,
            onChange: ev => runtime.setStateValue(node.bind, Number(ev.target.value)),
            style: { width: '100%', accentColor: TONE_COLOR.accent, cursor: 'pointer' }
          })
        ]
      },
      key
    )
  }

  if (type === 'stepper') {
    const current = toNum(runtime.state[node.bind], node.min)
    const stepVal = Number(node.step) || 1
    const bump = delta => {
      const next = Math.max(node.min, Math.min(node.max, Math.round((current + delta) * 1e6) / 1e6))
      runtime.setStateValue(node.bind, next)
    }
    const btnStyle = {
      width: '28px',
      height: '28px',
      borderRadius: '7px',
      border: '1px solid var(--ui-stroke-secondary, rgba(127,127,127,0.28))',
      background: 'transparent',
      color: 'inherit',
      cursor: 'pointer',
      fontWeight: 700,
      fontSize: '0.95em'
    }
    return jsxs(
      'div',
      {
        style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px' },
        children: [
          jsx('span', { style: { fontSize: '0.86em', color: TONE_COLOR.muted }, children: interpolateText(node.label, runtime.state) }),
          jsxs('div', {
            style: { display: 'inline-flex', alignItems: 'center', gap: '8px' },
            children: [
              jsx('button', { type: 'button', onClick: () => bump(-stepVal), disabled: current <= node.min, style: btnStyle, children: '−' }),
              jsx('span', {
                style: { minWidth: '46px', textAlign: 'center', fontWeight: 600, fontVariantNumeric: 'tabular-nums' },
                children: `${current}${node.unit || ''}`
              }),
              jsx('button', { type: 'button', onClick: () => bump(stepVal), disabled: current >= node.max, style: btnStyle, children: '+' })
            ]
          })
        ]
      },
      key
    )
  }

  if (type === 'input') {
    const val = runtime.state[node.bind] ?? ''
    return jsxs(
      'label',
      {
        style: { display: 'flex', flexDirection: 'column', gap: '4px' },
        children: [
          node.label && jsx('span', { style: { fontSize: '0.82em', color: TONE_COLOR.muted }, children: interpolateText(node.label, runtime.state) }),
          jsx('input', {
            type: node.inputType || 'text',
            value: String(val),
            placeholder: node.placeholder || '',
            onChange: ev =>
              runtime.setStateValue(
                node.bind,
                node.inputType === 'number' ? (ev.target.value === '' ? 0 : Number(ev.target.value)) : ev.target.value
              ),
            style: {
              padding: '6px 10px',
              borderRadius: '8px',
              border: '1px solid var(--ui-stroke-secondary, rgba(127,127,127,0.28))',
              background: 'transparent',
              color: 'inherit',
              fontSize: '0.88em'
            }
          })
        ]
      },
      key
    )
  }

  if (type === 'select') {
    const current = runtime.state[node.bind]
    const options = node.options || []
    if (node.variant === 'segmented') {
      return jsxs(
        'div',
        {
          style: { display: 'flex', flexDirection: 'column', gap: '5px' },
          children: [
            node.label && jsx('span', { style: { fontSize: '0.82em', color: TONE_COLOR.muted }, children: interpolateText(node.label, runtime.state) }),
            jsx('div', {
              style: { display: 'inline-flex', flexWrap: 'wrap', gap: '4px', padding: '3px', borderRadius: '8px', background: 'rgba(127,127,127,0.1)', alignSelf: 'flex-start' },
              children: options.map((opt, idx) => {
                const selected = String(opt.value) === String(current)
                return jsx(
                  'button',
                  {
                    type: 'button',
                    onClick: () => runtime.setStateValue(node.bind, opt.value),
                    style: {
                      border: 'none',
                      borderRadius: '6px',
                      padding: '4px 10px',
                      fontSize: '0.82em',
                      fontWeight: selected ? 600 : 500,
                      cursor: 'pointer',
                      background: selected ? 'var(--ui-bg-editor, #fff)' : 'transparent',
                      color: selected ? 'var(--ui-text-primary, inherit)' : TONE_COLOR.muted
                    },
                    children: opt.label
                  },
                  idx
                )
              })
            })
          ]
        },
        key
      )
    }
    return jsxs(
      'label',
      {
        style: { display: 'flex', flexDirection: 'column', gap: '4px' },
        children: [
          node.label && jsx('span', { style: { fontSize: '0.82em', color: TONE_COLOR.muted }, children: interpolateText(node.label, runtime.state) }),
          jsx('select', {
            value: String(current ?? options[0]?.value ?? ''),
            onChange: ev => {
              const found = options.find(o => String(o.value) === ev.target.value)
              runtime.setStateValue(node.bind, found ? found.value : ev.target.value)
            },
            style: {
              padding: '6px 10px',
              borderRadius: '8px',
              border: '1px solid var(--ui-stroke-secondary, rgba(127,127,127,0.28))',
              background: 'var(--ui-bg-editor, transparent)',
              color: 'inherit',
              fontSize: '0.88em'
            },
            children: options.map((opt, idx) => jsx('option', { value: String(opt.value), children: opt.label }, idx))
          })
        ]
      },
      key
    )
  }

  if (type === 'toggle') {
    const checked = Boolean(runtime.state[node.bind])
    return jsxs(
      'label',
      {
        style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', cursor: 'pointer' },
        children: [
          jsxs('div', {
            children: [
              jsx('div', { style: { fontSize: '0.88em', fontWeight: 500 }, children: interpolateText(node.label, runtime.state) }),
              node.description &&
                jsx('div', { style: { fontSize: '0.78em', color: TONE_COLOR.muted }, children: interpolateText(node.description, runtime.state) })
            ]
          }),
          jsx('input', {
            type: 'checkbox',
            checked,
            onChange: ev => runtime.setStateValue(node.bind, ev.target.checked),
            style: { width: '16px', height: '16px', accentColor: TONE_COLOR.accent, cursor: 'pointer' }
          })
        ]
      },
      key
    )
  }

  if (type === 'button') {
    const variant = node.variant || 'primary'
    const styles = {
      primary: { background: TONE_COLOR.accent, color: '#fff', border: 'none' },
      secondary: { background: 'rgba(127,127,127,0.12)', color: 'inherit', border: '1px solid var(--ui-stroke-secondary, rgba(127,127,127,0.25))' },
      ghost: { background: 'transparent', color: 'inherit', border: '1px solid transparent' },
      danger: { background: '#dc2626', color: '#fff', border: 'none' }
    }
    return jsx(
      'button',
      {
        type: 'button',
        onClick: () => runtime.runActions(node.actions || []),
        style: {
          ...styles[variant],
          borderRadius: '8px',
          padding: '6px 12px',
          fontSize: '0.84em',
          fontWeight: 600,
          cursor: 'pointer',
          alignSelf: 'flex-start'
        },
        children: interpolateText(node.label, runtime.state)
      },
      key
    )
  }

  return null
}

// ─── Top-Level Reactive Intelligent UI Card ──────────────────────────────────

function IntelligentUiCard({ spec, sessionId, ctx }) {
  const initialState = useMemo(() => ({ ...(spec.state || {}) }), [spec])
  const [state, setState] = useState(initialState)
  const [showJson, setShowJson] = useState(false)

  useEffect(() => {
    setState({ ...(spec.state || {}) })
  }, [spec])

  const setStateValue = useCallback((key, value) => {
    setState(prev => ({ ...prev, [key]: value }))
  }, [])

  const sendPrompt = useCallback(
    prompt => {
      const target = sessionId === undefined ? null : sessionId
      const ok = sdk.host?.composer?.submit ? sdk.host.composer.submit(target, prompt) : false
      if (!ok && sdk.host?.notify) {
        sdk.host.notify({ kind: 'info', message: `Queued prompt: ${prompt}` })
      }
    },
    [sessionId]
  )

  const runActions = useCallback(
    actions => {
      setState(prev => {
        let next = prev
        for (const action of actions) {
          if (action.type === 'set') {
            next = { ...next, [action.key]: evaluateValue(action.value, next) }
          } else if (action.type === 'toggle') {
            next = { ...next, [action.key]: !next[action.key] }
          } else if (action.type === 'reset') {
            next = { ...initialState }
          } else if (action.type === 'send') {
            const prompt = interpolateText(action.prompt, next).trim().slice(0, MAX_SEND_LENGTH)
            if (prompt) sendPrompt(prompt)
          } else if (action.type === 'insert') {
            const text = interpolateText(action.text, next).trim()
            if (text && sdk.host?.composer?.insertText) {
              void sdk.host.composer.insertText(sessionId === undefined ? null : sessionId, text)
            }
          } else if (action.type === 'copy') {
            const text = interpolateText(action.text, next)
            if (ctx?.os?.writeClipboard) {
              void ctx.os.writeClipboard(text)
            }
            if (sdk.host?.notify) {
              sdk.host.notify({ kind: 'success', message: 'Copied to clipboard' })
            }
          }
        }
        return next
      })
    },
    [ctx, initialState, sendPrompt, sessionId]
  )

  const runtime = useMemo(
    () => ({ state, setStateValue, runActions, sendPrompt }),
    [runActions, sendPrompt, setStateValue, state]
  )

  const hasHeader = Boolean(spec.title || spec.subtitle)
  return jsxs('section', {
    style: SHELL_STYLE,
    children: [
      jsxs('div', {
        style: {
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'flex-start',
          gap: '10px',
          marginBottom: hasHeader ? '12px' : '6px'
        },
        children: [
          jsxs('div', {
            style: { minWidth: 0 },
            children: [
              spec.title &&
                jsx('div', {
                  style: { fontWeight: 700, fontSize: '1.04em', letterSpacing: '-0.015em' },
                  children: interpolateText(spec.title, state)
                }),
              spec.subtitle &&
                jsx('div', {
                  style: { fontSize: '0.83em', color: TONE_COLOR.muted, marginTop: '2px' },
                  children: interpolateText(spec.subtitle, state)
                })
            ]
          }),
          jsxs('div', {
            style: { display: 'inline-flex', alignItems: 'center', gap: '4px', flexShrink: 0 },
            children: [
              Object.keys(initialState).length > 0 &&
                jsx('button', {
                  type: 'button',
                  onClick: () => setState({ ...initialState }),
                  title: 'Reset interactive controls',
                  style: {
                    border: 'none',
                    background: 'transparent',
                    color: TONE_COLOR.muted,
                    cursor: 'pointer',
                    fontSize: '0.74em',
                    padding: '2px 6px',
                    borderRadius: '5px'
                  },
                  children: 'Reset'
                }),
              jsx('button', {
                type: 'button',
                onClick: () => setShowJson(v => !v),
                title: 'Inspect Intelligent UI spec',
                style: {
                  border: 'none',
                  background: 'transparent',
                  color: TONE_COLOR.muted,
                  cursor: 'pointer',
                  fontSize: '0.74em',
                  padding: '2px 6px',
                  borderRadius: '5px'
                },
                children: showJson ? 'UI' : 'Spec'
              })
            ]
          })
        ]
      }),
      showJson
        ? jsx('pre', {
            style: {
              margin: 0,
              padding: '10px',
              borderRadius: '8px',
              background: 'rgba(127,127,127,0.08)',
              overflowX: 'auto',
              fontSize: '0.78em',
              maxHeight: '360px'
            },
            children: JSON.stringify(spec, null, 2)
          })
        : renderNode(spec.root, runtime, 'root')
    ]
  })
}

// ─── Tool Media & Transcript Directive Hosts ─────────────────────────────────

function ToolMediaHost({ file, result, sessionId, fallback, ctx }) {
  const inlineSpec = useMemo(() => extractSpecFromToolResult(result), [result])
  const [spec, setSpec] = useState(inlineSpec)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    if (inlineSpec) {
      setSpec(inlineSpec)
      setFailed(false)
      return
    }
    let live = true
    file
      .resolveUrl()
      .then(async url => {
        const decoded = decodeDataUrlJson(url)
        if (decoded) {
          if (live) setSpec(decoded)
          return
        }
        const res = await fetch(url)
        const json = await res.json()
        if (live && json && json.root) setSpec(json)
        else if (live) setFailed(true)
      })
      .catch(() => {
        if (live) setFailed(true)
      })
    return () => {
      live = false
    }
  }, [file, inlineSpec])

  if (failed || !spec) return fallback
  return jsx(IntelligentUiCard, { spec, sessionId, ctx })
}

function DirectiveHost({ attrs, sessionId, streaming, ctx }) {
  const renderId = typeof attrs?.id === 'string' ? attrs.id.trim() : ''
  const [spec, setSpec] = useState(null)
  const [error, setError] = useState('')

  useEffect(() => {
    if (streaming || !renderId || !ctx?.rest) return
    let live = true
    ctx
      .rest(`/renders/${encodeURIComponent(renderId)}`)
      .then(data => {
        if (live && data && data.root) {
          setSpec(data)
          setError('')
        } else if (live) {
          setError('Render not found')
        }
      })
      .catch(err => {
        if (live) setError(err?.message || 'Unable to load UI card')
      })
    return () => {
      live = false
    }
  }, [ctx, renderId, streaming])

  if (!renderId) return null
  if (streaming || (!spec && !error)) {
    return jsx('div', {
      style: { ...SHELL_STYLE, color: TONE_COLOR.muted, fontSize: '0.84em' },
      children: `Loading interactive UI (${renderId})…`
    })
  }
  if (error) {
    return jsx('div', {
      style: { ...SHELL_STYLE, color: TONE_COLOR.danger, fontSize: '0.84em' },
      children: `Intelligent UI (${renderId}): ${error}`
    })
  }
  return jsx(IntelligentUiCard, { spec, sessionId, ctx })
}

// ─── Interactive Gallery & Playground (⌘K → Intelligent UI: Open Gallery) ────

export const GALLERY_EXAMPLES = [
  {
    id: 'bagel-scaler',
    title: 'Bagel Recipe Scaler',
    subtitle: 'Adjust the bagel count and watch every ingredient scale live.',
    state: { bagels: 7, hydration: 60 },
    root: {
      type: 'stack',
      direction: 'vertical',
      gap: 12,
      children: [
        { type: 'stepper', bind: 'bagels', label: 'Bagels', min: 1, max: 24, step: 1 },
        { type: 'slider', bind: 'hydration', label: 'Hydration', min: 52, max: 68, step: 1, unit: '%', showValue: true },
        {
          type: 'kv',
          items: [
            { label: 'Bread flour', value: '{{ round(75 * bagels) }} g' },
            { label: 'Water', value: '{{ round(75 * bagels * hydration / 100) }} g' },
            { label: 'Salt (2%)', value: '{{ round(75 * bagels * 0.02, 1) }} g' },
            { label: 'Instant yeast', value: '{{ round(0.7 * bagels, 1) }} g' },
            { label: 'Total dough weight', value: '{{ round(75 * bagels * (1 + hydration / 100 + 0.02)) }} g', tone: 'accent' }
          ]
        },
        {
          type: 'button',
          label: 'Ask Hermes for a baking timeline',
          variant: 'primary',
          actions: [{ type: 'send', prompt: 'Give me a step-by-step baking schedule for {{ bagels }} bagels at {{ hydration }}% hydration.' }]
        }
      ]
    }
  },
  {
    id: 'weather-compare',
    title: 'Seattle vs. Portland — Sunday',
    subtitle: 'Side-by-side comparison with native metric cards and a recommendation.',
    state: { unit: 'F' },
    root: {
      type: 'stack',
      direction: 'vertical',
      gap: 10,
      children: [
        {
          type: 'select',
          bind: 'unit',
          label: 'Temperature unit',
          variant: 'segmented',
          options: [
            { label: 'Fahrenheit (°F)', value: 'F' },
            { label: 'Celsius (°C)', value: 'C' }
          ]
        },
        {
          type: 'grid',
          columns: 2,
          gap: 10,
          children: [
            {
              type: 'card',
              title: 'Seattle, WA',
              subtitle: 'Morning fog → afternoon sun',
              children: [
                { type: 'metric', label: 'High', value: "{{ unit == 'F' ? '53°F' : '12°C' }}", hint: "Low {{ unit == 'F' ? '38°F' : '3°C' }}" },
                { type: 'kv', items: [{ label: 'Rain chance', value: '2%' }, { label: 'Best sunshine', value: '1–5 PM' }] }
              ]
            },
            {
              type: 'card',
              title: 'Portland, OR',
              subtitle: 'Mostly sunny all day',
              badge: 'Winner',
              tone: 'success',
              children: [
                { type: 'metric', label: 'High', value: "{{ unit == 'F' ? '56°F' : '13°C' }}", delta: "+3°F warmer", deltaTone: 'success' },
                { type: 'kv', items: [{ label: 'Rain chance', value: '3%' }, { label: 'Best sunshine', value: '9 AM–5 PM' }] }
              ]
            }
          ]
        },
        {
          type: 'callout',
          tone: 'info',
          title: 'Recommendation',
          content: 'Portland has the edge for morning outdoor plans; Seattle clears up by early afternoon.'
        }
      ]
    }
  },
  {
    id: 'run-chart',
    title: 'Last Eight 5K Runs',
    subtitle: 'Click any point on the chart to inspect that run.',
    state: { selected: 7 },
    root: {
      type: 'stack',
      direction: 'vertical',
      gap: 10,
      children: [
        {
          type: 'chart',
          chartType: 'area',
          title: 'Finish time (minutes)',
          unit: 'm',
          bind: 'selected',
          height: 175,
          data: [
            { label: 'Run 1', value: 28.2, detail: '28:12' },
            { label: 'Run 2', value: 27.8, detail: '27:48' },
            { label: 'Run 3', value: 27.5, detail: '27:30' },
            { label: 'Run 4', value: 26.9, detail: '26:54' },
            { label: 'Run 5', value: 27.1, detail: '27:06' },
            { label: 'Run 6', value: 26.4, detail: '26:24' },
            { label: 'Run 7', value: 26.0, detail: '26:00' },
            { label: 'Run 8', value: 25.7, detail: '25:42' }
          ]
        },
        {
          type: 'grid',
          columns: 2,
          gap: 10,
          children: [
            { type: 'metric', label: 'Selected run', value: 'Run {{ selected + 1 }}' },
            { type: 'metric', label: 'Overall improvement', value: '-2m 30s', delta: '-8.9%', deltaTone: 'success' }
          ]
        }
      ]
    }
  },
  {
    id: 'draft-diff',
    title: 'Launch Draft Changes',
    subtitle: 'Toggle between inline word diff and side-by-side comparison.',
    state: {},
    root: {
      type: 'diff',
      title: 'Beta launch note',
      beforeLabel: 'Original',
      afterLabel: 'Revised',
      before: 'The beta opens Tuesday. Get approval from Design before launch. Invite 50 teams.',
      after: 'The beta opens Thursday. Get approval from Design and Support before launch. Invite 50 teams.'
    }
  }
]

function GalleryPage({ ctx }) {
  const [selected, setSelected] = useState(GALLERY_EXAMPLES[0].id)
  const [customJson, setCustomJson] = useState(() => JSON.stringify(GALLERY_EXAMPLES[0], null, 2))
  const [parseError, setParseError] = useState('')
  const [customSpec, setCustomSpec] = useState(GALLERY_EXAMPLES[0])

  const loadExample = example => {
    setSelected(example.id)
    setCustomSpec(example)
    setCustomJson(JSON.stringify(example, null, 2))
    setParseError('')
  }

  const onJsonChange = text => {
    setCustomJson(text)
    try {
      const parsed = JSON.parse(text)
      if (!parsed || typeof parsed !== 'object' || !parsed.root) {
        setParseError('Spec JSON must include a root node.')
        return
      }
      setCustomSpec(parsed)
      setParseError('')
    } catch (err) {
      setParseError(err?.message || 'Invalid JSON')
    }
  }

  return jsxs('div', {
    style: { padding: '24px', maxWidth: '1040px', margin: '0 auto', display: 'flex', flexDirection: 'column', gap: '18px' },
    children: [
      jsxs('div', {
        children: [
          jsx('h1', { style: { margin: 0, fontSize: '1.35rem', fontWeight: 700 }, children: 'Intelligent UI Gallery & Playground' }),
          jsx('p', {
            style: { margin: '4px 0 0', color: TONE_COLOR.muted, fontSize: '0.9rem' },
            children: 'Preview Hermes Intelligent UI primitives live, or edit the JSON spec below to test custom cards.'
          })
        ]
      }),
      jsx('div', {
        style: { display: 'flex', flexWrap: 'wrap', gap: '8px' },
        children: GALLERY_EXAMPLES.map(ex =>
          jsx(
            'button',
            {
              type: 'button',
              onClick: () => loadExample(ex),
              style: {
                padding: '6px 12px',
                borderRadius: '8px',
                border: '1px solid var(--ui-stroke-secondary, rgba(127,127,127,0.25))',
                background: selected === ex.id ? TONE_BG.accent : 'transparent',
                color: selected === ex.id ? TONE_COLOR.accent : 'inherit',
                fontWeight: selected === ex.id ? 600 : 500,
                cursor: 'pointer',
                fontSize: '0.85rem'
              },
              children: ex.title
            },
            ex.id
          )
        )
      }),
      jsx(IntelligentUiCard, { spec: customSpec, sessionId: null, ctx }),
      jsxs('div', {
        style: { display: 'flex', flexDirection: 'column', gap: '6px' },
        children: [
          jsx('div', { style: { fontSize: '0.84rem', fontWeight: 600, color: TONE_COLOR.muted }, children: 'Live Spec Editor (JSON)' }),
          parseError && jsx('div', { style: { fontSize: '0.82rem', color: TONE_COLOR.danger }, children: parseError }),
          jsx('textarea', {
            value: customJson,
            onChange: ev => onJsonChange(ev.target.value),
            rows: 14,
            spellCheck: false,
            style: {
              width: '100%',
              fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
              fontSize: '0.8rem',
              padding: '12px',
              borderRadius: '10px',
              border: '1px solid var(--ui-stroke-secondary, rgba(127,127,127,0.25))',
              background: 'var(--ui-bg-editor, rgba(127,127,127,0.05))',
              color: 'inherit',
              boxSizing: 'border-box'
            }
          })
        ]
      })
    ]
  })
}

// ─── Plugin Registration ─────────────────────────────────────────────────────

const plugin = {
  id: PLUGIN_ID,
  register(ctx) {
    if (typeof sdk.TOOL_MEDIA_RENDERER_AREA === 'string') {
      ctx.register({
        id: 'render-ui-media',
        area: sdk.TOOL_MEDIA_RENDERER_AREA,
        data: {
          tools: ['render_ui'],
          render: props => jsx(ToolMediaHost, { ...props, ctx })
        }
      })
    }

    if (typeof sdk.TRANSCRIPT_DIRECTIVE_AREA === 'string') {
      ctx.register({
        id: 'iui-directive',
        area: sdk.TRANSCRIPT_DIRECTIVE_AREA,
        data: {
          name: 'iui',
          render: props => jsx(DirectiveHost, { ...props, ctx })
        }
      })
    }

    if (typeof sdk.ROUTES_AREA === 'string') {
      ctx.register({
        id: 'iui-gallery-route',
        area: sdk.ROUTES_AREA,
        data: { path: GALLERY_ROUTE },
        render: () => jsx(GalleryPage, { ctx })
      })
    }

    if (typeof sdk.PALETTE_AREA === 'string') {
      ctx.register({
        id: 'iui-open-gallery',
        area: sdk.PALETTE_AREA,
        data: {
          label: 'Intelligent UI: Open Gallery & Playground',
          run: () => sdk.host.navigate(GALLERY_ROUTE)
        }
      })
    }
  }
}

export default plugin

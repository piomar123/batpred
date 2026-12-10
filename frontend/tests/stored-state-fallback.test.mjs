import assert from 'node:assert/strict'
import fs from 'node:fs'
import { test } from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'

const source = fs.readFileSync(new URL('../src/hooks/useStoredState.ts', import.meta.url), 'utf8')
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText

/** Render the hook once with a minimal React stand-in that runs each effect twice, as StrictMode does in development. */
function render(storage, key, fallback, allowed, options) {
  const writes = []
  const localStorage = {
    getItem: (name) => (name in storage ? storage[name] : null),
    setItem: (name, value) => { storage[name] = value; writes.push(value) }
  }
  let state
  const react = {
    useRef: (initial) => ({ current: initial }),
    useState: (initial) => { state = typeof initial === 'function' ? initial() : initial; return [state, (next) => { state = next }] },
    useEffect: (effect) => { effect(); effect() }
  }
  const module = { exports: {} }
  vm.runInNewContext(compiled, { module, exports: module.exports, localStorage, require: () => react })
  const [value] = module.exports.useStoredState(key, fallback, allowed, options)
  return { value, writes }
}

test('by default the fallback is written back, as before', () => {
  const storage = {}
  assert.deepEqual(render(storage, 'k', 'dash', ['dash', 'plan']).writes, ['dash', 'dash'])
  assert.equal(storage.k, 'dash')
})

test('with persistFallback off, an unset preference stays unset', () => {
  const storage = {}
  const { value, writes } = render(storage, 'k', 'last', ['last', 'dash'], { persistFallback: false })
  assert.equal(value, 'last')
  assert.deepEqual(writes, [])
  assert.equal('k' in storage, false)
})

test('with persistFallback off, a stored choice is still kept', () => {
  const storage = { k: 'dash' }
  const { value, writes } = render(storage, 'k', 'last', ['last', 'dash'], { persistFallback: false })
  assert.equal(value, 'dash')
  assert.deepEqual(writes, ['dash', 'dash'])
})

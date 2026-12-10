import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import { test } from 'node:test'
import ts from 'typescript'

const source = fs.readFileSync(new URL('../src/utils/defaultPage.ts', import.meta.url), 'utf8')
const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText
const module = { exports: {} }
vm.runInNewContext(code, { module, exports: module.exports, URLSearchParams })
const { defaultPageStorageKey, LAST_PAGE, lastPageStorageKey, pageFromLink, resolveCurrentPage, resolveStartPage, shouldRememberPage, withLastPageOption } = module.exports
const pages = ['dash', 'plan', 'overview', 'charts', 'entity', 'cards']

test('navigation links supply internal page identifiers', () => {
  assert.equal(pageFromLink('./plan'), 'plan')
  assert.equal(pageFromLink('./dash?page=entity'), 'entity')
  assert.equal(pageFromLink('../?ui=classic'), null)
  assert.equal(pageFromLink('https://example.com'), null)
})

test('bare URLs use a validated preference, including under ingress', () => {
  for (const path of ['/ui/', '/ui', '/api/hassio_ingress/token/ui/']) {
    assert.equal(resolveCurrentPage(path, '', 'plan', pages), 'plan')
    assert.equal(resolveCurrentPage(path, '', 'overview', pages), 'overview')
    assert.equal(resolveCurrentPage(path, '', 'invalid', pages), 'dash')
  }
})

test('explicit paths and query links override the preference', () => {
  assert.equal(resolveCurrentPage('/ui/charts', '', 'plan', pages), 'charts')
  assert.equal(resolveCurrentPage('/api/hassio_ingress/token/ui/', '?page=entity', 'plan', pages), 'entity')
  assert.equal(resolveCurrentPage('/ui/plan', '?page=cards', 'overview', pages), 'cards')
  assert.equal(resolveCurrentPage('/ui/plugin', '?page=cards&id=example', 'plan', pages), 'plugin')
})

test('default page storage is scoped to the installation path', () => {
  assert.equal(defaultPageStorageKey('/ui/'), 'predbat-default-page:/')
  assert.equal(defaultPageStorageKey('/ui/theme'), 'predbat-default-page:/')
  assert.equal(defaultPageStorageKey('/api/hassio_ingress/first/ui/'), 'predbat-default-page:/api/hassio_ingress/first/')
  assert.equal(defaultPageStorageKey('/api/hassio_ingress/second/ui/plan'), 'predbat-default-page:/api/hassio_ingress/second/')
  assert.equal(defaultPageStorageKey('/proxy/predbat/ui'), 'predbat-default-page:/proxy/predbat/')
})

test('the last opened page is the start page unless a fixed page is chosen', () => {
  assert.equal(LAST_PAGE, 'last')
  assert.equal(resolveStartPage('last', 'plan', pages), 'plan')
  assert.equal(resolveStartPage('last', 'charts', pages), 'charts')
  // Nothing remembered yet, or a page that no longer exists: Dashboard.
  assert.equal(resolveStartPage('last', null, pages), 'dash')
  assert.equal(resolveStartPage('last', 'removed', pages), 'dash')
  // A fixed choice opts out.
  assert.equal(resolveStartPage('dash', 'plan', pages), 'dash')
  assert.equal(resolveStartPage('overview', 'plan', pages), 'overview')
  // End to end with the URL: a bare address opens the last page, an explicit one wins.
  assert.equal(resolveCurrentPage('/api/hassio_ingress/token/ui/', '', resolveStartPage('last', 'plan', pages), pages), 'plan')
  assert.equal(resolveCurrentPage('/ui/charts', '', resolveStartPage('last', 'plan', pages), pages), 'charts')
})

test('the last opened page is stored per installation, apart from the preference', () => {
  assert.equal(lastPageStorageKey('/ui/plan'), 'predbat-last-page:/')
  assert.equal(lastPageStorageKey('/api/hassio_ingress/first/ui/'), 'predbat-last-page:/api/hassio_ingress/first/')
  assert.notEqual(lastPageStorageKey('/ui/'), defaultPageStorageKey('/ui/'))
})

test('the Default page choices start with Last opened page, then every fixed page', () => {
  const options = withLastPageOption([{ value: 'dash', label: 'Dashboard' }, { value: 'plan', label: 'Plan' }])
  assert.deepEqual([...options.map(option => option.value)], ['last', 'dash', 'plan'])
  assert.equal(options[0].label, 'Last opened page')
})

test('known pages are remembered, except UI Settings, plugins and unknown pages', () => {
  const allowed = [...pages, 'theme']
  for (const page of ['dash', 'plan', 'charts', 'entity']) assert.equal(shouldRememberPage(page, allowed), true, page)
  for (const page of ['theme', 'plugin', 'unknown']) assert.equal(shouldRememberPage(page, allowed), false, page)
})

import test from 'node:test';
import assert from 'node:assert/strict';
import { loginHref, safeReturnTo } from '../src/components/return-to.ts';

test('safeReturnTo keeps same-site root-relative paths', () => {
  assert.equal(safeReturnTo('/server/tsl'), '/server/tsl');
  assert.equal(safeReturnTo('/server/tsl?rpage=2#reviews'), '/server/tsl?rpage=2#reviews');
  assert.equal(safeReturnTo('/?q=%E7%94%9F%E5%AD%98'), '/?q=%E7%94%9F%E5%AD%98');
  assert.equal(safeReturnTo('/'), '/');
});

test('safeReturnTo rejects external, protocol-relative and backslash targets', () => {
  for (const bad of [
    'https://evil.example/', 'http:/evil.example', 'javascript:alert(1)', 'data:text/html,x',
    '//evil.example', '///evil.example', '/\\evil.example', '\\\\evil.example', '\\/evil.example',
    '/%2F%2Fevil.example', '/%5Cevil.example', '/%2f/evil.example', 'evil.example', 'server/x',
    '/\tevil', '/\nevil', '/ /evil', '/%0aevil', '/%E0%A4%A', '', '   ', '/login', '/login/', '/login?returnTo=/x',
    '/a/..//elsewhere.test', '/api/account/logout', '/' + 'a'.repeat(600), null, undefined, 42, ['/x'],
  ]) {
    assert.equal(safeReturnTo(bad), '/', String(bad));
  }
});

test('loginHref only carries a sanitized returnTo', () => {
  assert.equal(loginHref('/server/tsl#reviews'), '/login?returnTo=%2Fserver%2Ftsl%23reviews');
  assert.equal(loginHref('/'), '/login');
  assert.equal(loginHref('//evil.example'), '/login');
});

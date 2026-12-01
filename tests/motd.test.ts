import assert from 'node:assert/strict';
import { test } from 'node:test';
import { motdColor, motdColorLight, motdVars, normalizeRuns } from '../src/components/motd.ts';

const lum = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((s) => (s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};
const contrast = (a: string, b: string) => {
  const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m);
  return (x! + 0.05) / (y! + 0.05);
};

test('light MOTD colours keep ≥ 4.5:1 on the light well for every Minecraft colour', () => {
  for (const name of ['white', 'yellow', 'aqua', 'green', 'gold', 'gray', 'light_purple', 'red', 'blue', 'black', 'dark_blue', '#ff0', '#FFFFFF']) {
    const c = motdColorLight(name);
    assert.match(c ?? '', /^#[0-9a-f]{6}$/, name);
    assert.ok(contrast(c!, '#f1f5f9') >= 4.5, `${name} → ${c} contrast ${contrast(c!, '#f1f5f9').toFixed(2)}`);
  }
  // already dark colours are left alone
  assert.equal(motdColorLight('dark_blue'), '#0000aa');
});

test('dark MOTD colours keep ≥ 4.5:1 on the dark well; light codes are unchanged', () => {
  for (const name of ['black', 'dark_blue', 'dark_gray', 'dark_red', 'dark_purple', 'dark_green', 'blue', 'gray', '#000']) {
    const c = motdColor(name);
    assert.ok(contrast(c!, '#131519') >= 4.5, `${name} → ${c} contrast ${contrast(c!, '#131519').toFixed(2)}`);
  }
  assert.equal(motdColor('white'), '#ffffff');
  assert.equal(motdColor('yellow'), '#ffff55');
});

test('MOTD colour whitelist rejects anything that is not a colour', () => {
  for (const bad of ['constructor', '__proto__', 'toString', 'red;background:url(x)', 'expression(alert(1))', '#12345g', 'rgb(1,2,3)', 'var(--x)', '', null, undefined]) {
    assert.equal(motdColor(bad), null, String(bad));
    assert.equal(motdColorLight(bad), null, String(bad));
    assert.equal(motdVars(bad), null, String(bad));
  }
  assert.match(motdVars('gold') ?? '', /^--mc:#[0-9a-f]{6};--mcl:#[0-9a-f]{6}$/);
});

test('normalizeRuns strips section codes and drops non-text runs', () => {
  const runs = normalizeRuns([{ text: '§a欢迎', color: 'green', bold: true }, { text: 42 }, null, { text: '' }, { text: '<b>x</b>' }]);
  assert.deepEqual(runs, [
    { text: '欢迎', color: 'green', bold: true, italic: false },
    { text: '<b>x</b>', color: undefined, bold: false, italic: false },
  ]);
});

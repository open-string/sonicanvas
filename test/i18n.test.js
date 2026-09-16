import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const { setLang, setPlatform, t } = await import('../web/i18n.js');

test('i18n: zh/en 词典键集合相等（对称性守住 —— 缺翻即在界面漏字）', async () => {
  const src = readFileSync(join(HERE, '..', 'web', 'i18n.js'), 'utf8');
  const keyLists = [...src.matchAll(/^(?:const|let)\s+(zh|en)\s*=\s*\{[^}]*?$/gm)];
  // 更稳的做法：运行时探测 —— 逐个 t() 回退语义（缺失时回退 key 本身）
  const keys = [...src.matchAll(/'([a-zA-Z][\w.]*)':/g)].map((m) => m[1]);
  const zhKeys = new Set();
  const enKeys = new Set();
  let inZh = false;
  let inEn = false;
  for (const line of src.split('\n')) {
    if (/^const zh = \{/.test(line)) { inZh = true; continue; }
    if (/^const en = \{/.test(line)) { inEn = true; inZh = false; continue; }
    if (inZh || inEn) {
      const m = line.match(/^\s*'([a-zA-Z][\w.]*)':/);
      if (m) (inZh ? zhKeys : enKeys).add(m[1]);
      if (/^\};/.test(line)) { inZh = false; inEn = false; }
    }
  }
  assert.ok(zhKeys.size > 400, `zh 键数异常: ${zhKeys.size}`);
  const onlyZh = [...zhKeys].filter((k) => !enKeys.has(k));
  const onlyEn = [...enKeys].filter((k) => !zhKeys.has(k));
  assert.deepEqual(onlyZh, [], '仅 zh 有的键');
  assert.deepEqual(onlyEn, [], '仅 en 有的键');
});

test('i18n: app.js 用到的每个键在两语言都可解析（t 不回退到 key 本身）', async () => {
  const app = readFileSync(join(HERE, '..', 'web', 'app.js'), 'utf8');
  // 动态拼接（t('settings.' + th)）静态提取只能拿到前缀 —— 忽略以 '.' 结尾的片段
  const used = [...app.matchAll(/\bt\('([a-zA-Z][\w.]*)'/g)].map((m) => m[1]).filter((k) => !k.endsWith('.'));
  const missing = [];
  for (const platform of ['macos', 'windows']) for (const lang of ['zh', 'en']) {
    setPlatform(platform); setLang(lang);
    for (const k of new Set(used)) {
      if (platform === 'macos' && k.startsWith('windows.')) continue;
      if (t(k) === k) missing.push(`${platform}:${lang}:${k}`);
    }
  }
  setPlatform('macos');
  assert.deepEqual(missing, []);
});

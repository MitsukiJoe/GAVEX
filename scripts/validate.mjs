#!/usr/bin/env node
// Static validation for GAVEX deliverables: presence, protocol SSOT drift, HTML/CSS red lines,
// asset hygiene/budgets/transparency, Markdown integrity, and tracked secret/DB guard.
// Usage: node scripts/validate.mjs [--check]
import { readFileSync, existsSync, statSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join, resolve, dirname, relative, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { createHash } from 'node:crypto';
import { inflateSync } from 'node:zlib';
import { execFileSync } from 'node:child_process';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CHECK_ONLY = process.argv.includes('--check');
const results = [];
const check = (file, name, ok, detail = '') => {
  results.push({ file, name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${file} · ${name}${detail ? '  — ' + detail : ''}`);
};
const read = (f) => readFileSync(join(ROOT, f), 'utf8');
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

const HTML = ['docs/index.html', 'docs/dashboard/index.html'];
const MD = ['SKILL.md', 'README.md', 'ARCHITECTURE.md'];
const ASSET_MANIFEST = {
  'docs/assets/favicon.png': { width: 64, height: 64, maxBytes: 12 * 1024, requireAlpha: true },
  'docs/assets/logo.png': { width: 128, height: 128, maxBytes: 30 * 1024, requireAlpha: true },
  'docs/assets/banner.png': { width: 1680, height: 720, maxBytes: 600 * 1024, requireAlpha: true },
  'docs/assets/dashboard-dark.png': { width: 1440, height: 1000, maxBytes: 350 * 1024, requireAlpha: false },
  'docs/assets/dashboard-light.png': { width: 1440, height: 1000, maxBytes: 350 * 1024, requireAlpha: false }
};
const ASSETS_TOTAL_BUDGET = Math.round(1.2 * 1024 * 1024); // 1.2 MiB
const REQUIRED_TEXT = [...HTML, ...MD, 'scripts/render-check.mjs'];

// ---------- PNG decoder (IHDR + real alpha pixel check, zero external deps) ----------
const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
function inspectPng(bytes) {
  if (bytes.length < 33 || !bytes.subarray(0, 8).equals(PNG_SIG)) {
    return { valid: false, reason: 'invalid PNG signature' };
  }
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  const bitDepth = bytes[24];
  const colorType = bytes[25];
  let off = 8;
  const idats = [];
  while (off + 12 <= bytes.length) {
    const len = bytes.readUInt32BE(off);
    const type = bytes.subarray(off + 4, off + 8).toString('ascii');
    if (off + 12 + len > bytes.length) return { valid: false, reason: 'truncated PNG chunk' };
    if (type === 'IDAT') idats.push(bytes.subarray(off + 8, off + 8 + len));
    off += 12 + len;
    if (type === 'IEND') break;
  }
  let hasTransparentPixel = false;
  if (colorType === 6 && bitDepth === 8 && idats.length) {
    const raw = inflateSync(Buffer.concat(idats));
    const bpp = 4;
    const stride = width * bpp;
    const prev = Buffer.alloc(stride);
    const cur = Buffer.alloc(stride);
    const paeth = (a, b, c) => {
      const p = a + b - c;
      const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
      return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
    };
    outer: for (let y = 0; y < height; y++) {
      const filter = raw[y * (stride + 1)];
      const rowOff = y * (stride + 1) + 1;
      for (let x = 0; x < stride; x++) {
        const val = raw[rowOff + x];
        const a = x >= bpp ? cur[x - bpp] : 0;
        const b = y > 0 ? prev[x] : 0;
        const c = (x >= bpp && y > 0) ? prev[x - bpp] : 0;
        let u = val;
        if (filter === 1) u = (val + a) & 255;
        else if (filter === 2) u = (val + b) & 255;
        else if (filter === 3) u = (val + ((a + b) >> 1)) & 255;
        else if (filter === 4) u = (val + paeth(a, b, c)) & 255;
        cur[x] = u;
        if ((x & 3) === 3 && u < 255) { hasTransparentPixel = true; break outer; }
      }
      cur.copy(prev);
    }
  }
  return { valid: true, width, height, bitDepth, colorType, hasTransparentPixel };
}

// ---------- Markdown table & protocol SSOT parsers ----------
function parseMarkdownTables(md) {
  const lines = md.replace(/```[\s\S]*?```/g, '').split('\n');
  const tables = [];
  for (let i = 0; i < lines.length - 1; i++) {
    if (!/^\s*\|/.test(lines[i]) || !/^\s*\|(?:\s*:?-+:?\s*\|)+/.test(lines[i + 1])) continue;
    const splitRow = (line) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((s) => s.trim());
    const headers = splitRow(lines[i]);
    const rows = [];
    let j = i + 2;
    while (j < lines.length && /^\s*\|/.test(lines[j])) {
      rows.push(splitRow(lines[j]));
      j++;
    }
    tables.push({ headers, rows });
    i = j - 1;
  }
  return tables;
}

function extractCommandTerminals(md) {
  const map = new Map();
  for (const t of parseMarkdownTables(md)) {
    if (t.headers[0] !== '指令') continue;
    for (const row of t.rows) {
      const cmdMatch = row[0]?.match(/`(gavex(?:AB|A|B)?)(?:\s|<|`)/);
      if (!cmdMatch) continue;
      const lastCell = row[row.length - 1] || '';
      const tokens = [...lastCell.matchAll(/`(GAVEX_FINAL_ACCEPTED|UNCONDITIONAL_CONSENSUS)`/g)].map((m) => m[1]);
      if (tokens.length) map.set(cmdMatch[1], tokens[tokens.length - 1]);
    }
  }
  return map;
}

function extractTokenIssuers(md) {
  const map = new Map();
  for (const t of parseMarkdownTables(md)) {
    if (t.headers[0] !== '令牌' || t.headers[1] !== '签发者') continue;
    for (const row of t.rows) {
      const tok = row[0]?.match(/`([A-Z0-9_]+)`/)?.[1];
      const issuer = row[1]?.trim();
      if (tok && issuer) map.set(tok, issuer);
    }
  }
  return map;
}

function parseFrontmatterList(fm, key) {
  const m = fm.match(new RegExp(`^\\s*${key}:\\s*\\[([^\\]]+)\\]`, 'm'));
  return m ? m[1].split(',').map((s) => s.trim().replace(/^["']|["']$/g, '')) : [];
}

function parseFrontmatterScalar(fm, key) {
  const m = fm.match(new RegExp(`^\\s*${key}:\\s*(.+)\\s*$`, 'm'));
  return m ? m[1].trim().replace(/^["']|["']$/g, '') : '';
}

function mapEquals(a, b) {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) if (b.get(k) !== v) return false;
  return true;
}

// ---------- presence ----------
for (const f of REQUIRED_TEXT) {
  const p = join(ROOT, f);
  const ok = existsSync(p) && statSync(p).size > 1024;
  check(f, 'exists & > 1024 B', ok, ok ? `${(statSync(p).size / 1024).toFixed(1)} KB` : 'missing or too small');
}
check('docs/.nojekyll', 'exists', existsSync(join(ROOT, 'docs/.nojekyll')));

// ---------- core patterns & self-tests ----------
const LEGACY = /\b(?:Tri|tri|triA|triB|triAB)\b|TRI_(?:FINAL_ACCEPTED|ESCALATED)|__tri\b/;
const VOCABULARY = ['GAVEX', 'gavexA', 'gavexB', 'gavexAB', 'GAVEX_FINAL_ACCEPTED', 'GAVEX_ESCALATED', '.gavex/ledger.md'];
const PILLARS = ['Guarded Write-Scopes', 'Adversarial Cross-Audit', 'Verifier Veto Gates', 'Execution Pipeline'];
const SIDE_BAR = /border-(left|right|inline-start|inline-end)\b|border-inline\s*:|box-shadow\s*:[^;]*inset\s+-?[1-9]/gi;
const OBSOLETE_BRAND = /三司会审|三司铁律|三司判词|三司会印|三司未齐印|三重职能[^\n]*缺一不可|刑部|都察院|大理寺|上呈圣裁|准予过堂|封驳重审|三方会审看板/;
const TOKEN_ALIAS_RE = /`(?:STEP_K_VERIFIED_PASS|STEP_K_REJECTED|UNCONDITIONAL_CONSENSUS|GAVEX_FINAL_ACCEPTED|GAVEX_ESCALATED)`\s*=\s*\*\*/;

// Guard self-tests: known forbidden fixtures must fail; valid fixtures stay valid.
const sidePattern = new RegExp(SIDE_BAR.source, 'i');
check('validator', 'detect all one-sided accent fixtures', ['border-left: 3px solid red', 'border-right: 4px solid red', 'border-inline-start: 3px solid red', 'border-inline-end: 3px solid red', 'border-inline: 3px solid red', 'box-shadow: inset 3px 0 red'].every((css) => sidePattern.test(css)));
check('validator', 'allow uniform 1px perimeter fixture', !sidePattern.test('border: 1px solid var(--line); box-shadow: none;'));
check('validator', 'detect legacy brand/mode/token fixtures', ['Tri', 'triA', 'triB', 'triAB', 'TRI_FINAL_ACCEPTED', 'TRI_ESCALATED', '.tri/ledger.md', 'window.__tri'].every((text) => LEGACY.test(text)));
check('validator', 'accept GAVEX protocol fixtures', VOCABULARY.every((text) => !LEGACY.test(text)));
check('validator', 'detect obsolete 三司 / token-alias drift fixtures',
  ['中文名：三司会审', '三司未齐印，一概驳回', '三重职能各司其职、缺一不可', '阶梯施工与三方会审看板'].every((s) => OBSOLETE_BRAND.test(s)) &&
  TOKEN_ALIAS_RE.test('`STEP_K_REJECTED` = **封驳重审**') &&
  !OBSOLETE_BRAND.test('中文名：三堂会审 —— 取多方审视、凭据裁决之意'));

// Self-test protocol drift parser on mutated tables
const goodCmdMd = '| 指令 | 模式 | 产出 |\n| --- | --- | --- |\n| `gavex <目标>` | 默认 B | `GAVEX_FINAL_ACCEPTED` |\n| `gavexA <问题>` | A | `UNCONDITIONAL_CONSENSUS` |\n| `gavexB <目标>` | B | `GAVEX_FINAL_ACCEPTED` |\n| `gavexAB <目标>` | AB | `GAVEX_FINAL_ACCEPTED` |';
const badCmdMd = goodCmdMd.replace('`UNCONDITIONAL_CONSENSUS`', '`GAVEX_FINAL_ACCEPTED`');
const goodIssMd = '| 令牌 | 签发者 | 含义 |\n| --- | --- | --- |\n| `STEP_K_VERIFIED_PASS` | Verifier K | pass |';
const badIssMd = goodIssMd.replace('Verifier K', 'Worker K-A');
check('validator', 'protocol table diff catches mutated terminals & issuers',
  !mapEquals(extractCommandTerminals(goodCmdMd), extractCommandTerminals(badCmdMd)) &&
  !mapEquals(extractTokenIssuers(goodIssMd), extractTokenIssuers(badIssMd)));

// ---------- SSOT contract from SKILL.md ----------
const skill = read('SKILL.md');
const fmMatch = skill.match(/^---\n([\s\S]*?)\n---\n/);
const fm = fmMatch ? fmMatch[1] : '';
check('SKILL.md', 'YAML frontmatter with name + description', !!fmMatch && /^name:\s*gavex\s*$/m.test(fm) && /^description:/m.test(fm));

const ssotDefaultMode = parseFrontmatterScalar(fm, 'default_mode');
const ssotModes = parseFrontmatterList(fm, 'modes');
const ssotTokens = parseFrontmatterList(fm, 'verdict_tokens');
const ssotPlatforms = parseFrontmatterList(fm, 'platforms');
const skillCmdTerminals = extractCommandTerminals(skill);
const skillTokenIssuers = extractTokenIssuers(skill);

check('SKILL.md', 'SSOT frontmatter matches §2 commands & §6 tokens',
  ssotDefaultMode === 'gavexB' &&
  JSON.stringify(ssotModes) === JSON.stringify(['gavexA', 'gavexB', 'gavexAB']) &&
  skillCmdTerminals.size === 4 &&
  skillCmdTerminals.get('gavex') === 'GAVEX_FINAL_ACCEPTED' &&
  skillCmdTerminals.get('gavexA') === 'UNCONDITIONAL_CONSENSUS' &&
  skillCmdTerminals.get('gavexB') === 'GAVEX_FINAL_ACCEPTED' &&
  skillCmdTerminals.get('gavexAB') === 'GAVEX_FINAL_ACCEPTED' &&
  skillTokenIssuers.size === ssotTokens.length &&
  ssotTokens.every((t) => skillTokenIssuers.has(t)) &&
  skillTokenIssuers.get('STEP_K_VERIFIED_PASS') === 'Verifier K' &&
  skillTokenIssuers.get('STEP_K_REJECTED') === 'Verifier K' &&
  skillTokenIssuers.get('UNCONDITIONAL_CONSENSUS') === 'Arbiter' &&
  skillTokenIssuers.get('GAVEX_FINAL_ACCEPTED') === 'Main-Agent' &&
  skillTokenIssuers.get('GAVEX_ESCALATED') === 'Main-Agent',
  `default=${ssotDefaultMode}, cmds=${skillCmdTerminals.size}, tokens=${skillTokenIssuers.size}, platforms=${ssotPlatforms.length}`);

const SKILL_TOKENS = ['STEP_K_VERIFIED_PASS', 'STEP_K_REJECTED', 'UNCONDITIONAL_CONSENSUS', 'GAVEX_FINAL_ACCEPTED', 'GAVEX_ESCALATED', 'gavexA', 'gavexB', 'gavexAB', 'Write-Scope', 'Verifier K', 'Worker K-A', 'G1', 'G2', 'G3', 'G4'];
const missingSkill = SKILL_TOKENS.filter((token) => !skill.includes(token));
check('SKILL.md', 'protocol vocabulary complete (tokens, modes, roles, gates)', missingSkill.length === 0, missingSkill.join(', '));
const missingPlatforms = ['OpenClaw', 'Claude Code', 'OpenCode', 'Pi', 'DSH', 'Hermes'].filter((platform) => !skill.includes(platform));
check('SKILL.md', 'all six supported platforms', missingPlatforms.length === 0, missingPlatforms.join(', '));

const ALLOWED_PROTOCOL_IDS = new Set([
  'gavex', ...ssotModes, ...ssotTokens, 'GAVEX_OWNER'
]);
function findUnknownProtocolIds(text) {
  const cleaned = text.replace(/`?STEP_\d+_(?:VERIFIED_PASS|REJECTED)`?/g, 'STEP_K_VERIFIED_PASS');
  const hits = cleaned.match(/\bgavex[A-Z]+\b|\bSTEP_(?:K|\d+)_[A-Z_]+\b|\bGAVEX_[A-Z_]+\b|\b[A-Z]+_CONSENSUS\b/g) || [];
  return [...new Set(hits.filter((id) => !ALLOWED_PROTOCOL_IDS.has(id)))];
}

// ---------- HTML ----------
const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
function tagBalance(html) {
  const src = html.replace(/<!--[\s\S]*?-->/g, '').replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '<$1></$1>');
  const stack = [], errors = [];
  const re = /<\/?([a-zA-Z][\w:-]*)\b[^>]*?(\/?)>/g;
  let m;
  while ((m = re.exec(src))) {
    const tag = m[1].toLowerCase(), closing = m[0][1] === '/', selfClose = m[2] === '/';
    if (tag === '!doctype' || VOID.has(tag)) continue;
    if (!closing) { if (!selfClose) stack.push(tag); continue; }
    const top = stack.pop();
    if (top !== tag) { errors.push(`expected </${top}> got </${tag}> near offset ${m.index}`); if (top) stack.push(top); if (errors.length > 4) break; }
  }
  if (stack.length) errors.push('unclosed: ' + stack.slice(-5).join(','));
  return errors;
}

const referencedAssets = new Set();
function recordAssetRef(sourceFile, rawUrl) {
  const clean = decodeURIComponent(rawUrl.split(/[?#]/)[0]);
  if (!clean || /^(?:[a-z]+:|\/\/|#)/i.test(clean)) return;
  const abs = resolve(ROOT, dirname(sourceFile), clean);
  const rel = relative(ROOT, abs).replace(/\\/g, '/');
  if (rel.startsWith('docs/assets/')) referencedAssets.add(rel);
}

for (const f of HTML) {
  if (!existsSync(join(ROOT, f))) continue;
  const html = read(f);
  check(f, 'GAVEX title + expanded name', /<title>GAVEX[^<]*Guarded Audit &amp; Verifier-gated Execution/.test(html));
  const missing = [...VOCABULARY, 'UNCONDITIONAL_CONSENSUS'].filter((token) => !html.includes(token));
  check(f, 'GAVEX vocabulary (modes, terminal tokens, ledger)', missing.length === 0, missing.join(', '));
  check(f, 'no legacy branding or identifiers', !LEGACY.test(html));
  check(f, 'no obsolete 三司 / token-alias drift', !OBSOLETE_BRAND.test(html) && !TOKEN_ALIAS_RE.test(html));
  const unknownIds = findUnknownProtocolIds(html);
  check(f, 'closed protocol identifier vocabulary', unknownIds.length === 0, unknownIds.join(', '));

  const staticHtml = html.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
  const local = [...staticHtml.matchAll(/(?:href|src)="([^"#]+)"/g)].map((m) => m[1]).filter((url) => !/^(?:[a-z]+:|\/\/)/i.test(url));
  const broken = local.filter((url) => !existsSync(join(ROOT, dirname(f), decodeURIComponent(url.split(/[?#]/)[0]))));
  check(f, 'local HTML links and iframe resolve', broken.length === 0, broken.length ? broken.join(', ') : local.length + ' links');
  for (const url of local) recordAssetRef(f, url);
  for (const m of html.matchAll(/url\(\s*['"]?([^'")]+)['"]?\s*\)/g)) recordAssetRef(f, m[1]);
  for (const m of staticHtml.matchAll(/srcset="([^"]+)"/g)) {
    for (const part of m[1].split(',')) recordAssetRef(f, part.trim().split(/\s+/)[0]);
  }

  const expectedPrefix = f.includes('dashboard/') ? '../assets/' : 'assets/';
  check(f, 'favicon points to favicon.png & nav icon points to logo.png',
    new RegExp(`<link[^>]+rel="icon"[^>]+href="${expectedPrefix.replace('.', '\\.')}favicon\\.png"`).test(staticHtml) &&
    new RegExp(`<img[^>]+src="${expectedPrefix.replace('.', '\\.')}logo\\.png"`).test(staticHtml));

  if (f.includes('dashboard/')) {
    check(f, 'mode buttons match GAVEX protocol', ['gavexA', 'gavexB', 'gavexAB'].every((mode) => html.includes('data-mode="' + mode + '"')) && html.includes('window.__gavex'));
    check(f, 'dashboard stays pure engineering telemetry (no 三堂会审)', !html.includes('三堂会审'));
  } else {
    check(f, 'G-A-V-EX pillar decomposition', PILLARS.every((pillar) => html.includes(pillar)) && (html.match(/data-pillar="/g) || []).length === 4);
    const cards = [...html.matchAll(/<article class="pillar"[\s\S]*?<\/article>/g)].map((m) => m[0]);
    check(f, 'all four pillars have Chinese + English prose', cards.length === 4 && cards.every((card) => /class="zh"/.test(card) && /class="en"/.test(card)));
    check(f, 'bilingual Gavel + Execution philosophy', html.includes('Gavel 法槌 + Execution 执行') && html.includes('Gavel + Execution'));
    check(f, 'GAVEX install paths & degraded: single-agent disclosure', html.includes('~/Developer/GAVEX') && html.includes('skills/gavex/SKILL.md') && html.includes('degraded: single-agent'));

    // English CJK boundary: allow exactly one <span lang="zh-Hans">三堂会审</span> inside #philosophy, plus #langBtn "中文".
    const extractClassSpans = (src, cls) => {
      const out = [];
      const openRe = new RegExp(`<span\\b[^>]*class="[^"]*\\b${cls}\\b[^"]*"[^>]*>`, 'g');
      let m;
      while ((m = openRe.exec(src))) {
        let depth = 1, pos = openRe.lastIndex;
        const tagRe = /<\/?span\b[^>]*>/g;
        tagRe.lastIndex = pos;
        let t;
        while ((t = tagRe.exec(src))) {
          if (t[0].startsWith('</')) depth--;
          else if (!t[0].endsWith('/>')) depth++;
          if (depth === 0) { out.push(src.slice(pos, t.index)); openRe.lastIndex = tagRe.lastIndex; break; }
        }
      }
      return out;
    };
    const philMatch = staticHtml.match(/<div class="protocol-note" id="philosophy">([\s\S]*?)<\/div>/);
    const philEn = philMatch ? extractClassSpans(philMatch[1], 'en').join(' ') : '';
    const aliasTags = philEn.match(/<span lang="zh-Hans">三堂会审<\/span>/g) || [];
    const philEnStripped = philEn.replace(/<span lang="zh-Hans">三堂会审<\/span>/, '').replace(/<[^>]+>/g, '');
    const allEnSpans = extractClassSpans(staticHtml.replace(/<button[^>]+id="langBtn"[^>]*>[\s\S]*?<\/button>/g, ''), 'en');
    const otherEnCjk = allEnSpans.filter((s) => /[\u4e00-\u9fff]/.test(s.replace(/<span lang="zh-Hans">三堂会审<\/span>/, '').replace(/<[^>]+>/g, '')));
    check(f, 'English cultural alias boundary (1x lang="zh-Hans" 三堂会审 in #philosophy, 0 other CJK)',
      aliasTags.length === 1 && !/[\u4e00-\u9fff]/.test(philEnStripped) && otherEnCjk.length === 0,
      `aliasTags=${aliasTags.length}, otherEnCjk=${otherEnCjk.length}`);
  }
  check(f, 'doctype + lang + viewport', /^<!doctype html>/i.test(html) && /<html[^>]+lang=/.test(html) && /name="viewport"/.test(html));
  const bal = tagBalance(html);
  check(f, 'tag balance', bal.length === 0, bal.join(' | '));
  const ids = [...html.replace(/<script[\s\S]*?<\/script>/gi, '').matchAll(/\sid="([^"]+)"/g)].map((x) => x[1]);
  const dup = ids.filter((x, i) => ids.indexOf(x) !== i);
  check(f, 'unique static ids', dup.length === 0, dup.length ? 'dup: ' + [...new Set(dup)].join(',') : `${ids.length} ids`);
  const scripts = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)].map((x) => x[1]);
  scripts.forEach((code, i) => {
    try { new vm.Script(code, { filename: `${f}#script${i}` }); check(f, `inline script #${i} syntax`, true, `${code.length} chars`); }
    catch (e) { check(f, `inline script #${i} syntax`, false, e.message); }
  });
  const styles = [...html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)].map((x) => x[1]).join('\n');
  const open = (styles.match(/\{/g) || []).length, close = (styles.match(/\}/g) || []).length;
  check(f, 'CSS brace balance', open === close, `{ ${open} / } ${close}`);
  const hits = [...html.matchAll(SIDE_BAR)].map((x) => x[0]);
  check(f, 'no one-sided accent bars (border-left/right/inline, inset side shadow)', hits.length === 0, hits.length ? hits.join(', ') : '0 hits');
  check(f, 'prefers-reduced-motion fallback', /prefers-reduced-motion/.test(html));
  check(f, 'dark + light themes', /data-theme="dark"\]/.test(html) && /data-theme="light"\]/.test(html));
}

// ---------- Markdown & Cross-Doc Protocol Consistency ----------
for (const f of MD) {
  if (!existsSync(join(ROOT, f))) continue;
  const md = read(f);
  const branded = f === 'SKILL.md' ? md.replace('Backward-compatible trigger aliases: triA / triB / triAB.', '') : md;
  check(f, 'GAVEX primary brand; no undocumented legacy identifiers', branded.includes('GAVEX') && !LEGACY.test(branded));
  check(f, 'no obsolete 三司 / token-alias drift', !OBSOLETE_BRAND.test(md) && !TOKEN_ALIAS_RE.test(md));
  check(f, 'discloses degraded: single-agent fallback', md.includes('degraded: single-agent'));
  const unknownIds = findUnknownProtocolIds(md);
  check(f, 'closed protocol identifier vocabulary', unknownIds.length === 0, unknownIds.join(', '));
  if (f !== 'README.md') {
    check(f, 'no cultural alias 三堂会审 in protocol/architecture docs', !md.includes('三堂会审'));
  }
  const fences = md.split('\n').filter((l) => /^\s*```/.test(l)).length;
  check(f, 'fenced code blocks balanced', fences % 2 === 0, `${fences} fence lines`);
  const prose = md.replace(/```[\s\S]*?```/g, '');
  const links = [...prose.matchAll(/!?\[[^\]]*\]\(([^)\s]+)\)/g)].map((x) => x[1]).filter((u) => !/^(https?:|mailto:|#)/.test(u));
  const dead = links.filter((u) => !existsSync(join(ROOT, dirname(f), decodeURIComponent(u.split('#')[0]))));
  check(f, 'relative links resolve', dead.length === 0, dead.length ? dead.join(', ') : `${links.length} links`);
  for (const u of links) recordAssetRef(f, u);
  const sideBarLine = new RegExp(SIDE_BAR.source, 'i');
  const bad = md.split('\n').filter((l) => sideBarLine.test(l) && !/(严禁|禁止|❌|Never|0 hits|为 0|次数为 0)/.test(l));
  check(f, 'side accent bar only mentioned as a prohibition', bad.length === 0, bad.length ? bad.join(' | ').slice(0, 200) : '');

  if (f !== 'SKILL.md') {
    const cmds = extractCommandTerminals(md);
    const issuers = extractTokenIssuers(md);
    check(f, 'invocation command terminals match SKILL.md SSOT', mapEquals(cmds, skillCmdTerminals),
      `parsed=${cmds.size}, expected=${skillCmdTerminals.size}`);
    check(f, 'verdict token issuers match SKILL.md SSOT', mapEquals(issuers, skillTokenIssuers),
      `parsed=${issuers.size}, expected=${skillTokenIssuers.size}`);
  }
}

const readme = read('README.md');
check('README.md', 'mermaid architecture diagrams', (readme.match(/```mermaid/g) || []).length >= 1, `${(readme.match(/```mermaid/g) || []).length} diagrams`);
check('README.md', 'comparison table + install + gavexA/gavexB/gavexAB + Write-Scope + Dashboard sections',
  /本质对比/.test(readme) && /快速安装/.test(readme) && /gavexA/.test(readme) && /gavexB/.test(readme) && /gavexAB/.test(readme) && /Write-Scope 防踩踏/.test(readme) && /Dashboard 预览/.test(readme));
check('README.md', 'naming section heading anchor preserved for SKILL.md & ARCHITECTURE.md',
  /^## 为什么叫 GAVEX？（设计哲学与命名拆解）$/m.test(readme));

// ---------- Asset hygiene, budgets, alpha transparency & zero duplicates ----------
const IMG_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.ico', '.svg']);
function listDocsImages(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.DS_Store') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listDocsImages(full));
    else if (IMG_EXTS.has(extname(entry.name).toLowerCase())) out.push(relative(ROOT, full).replace(/\\/g, '/'));
  }
  return out.sort();
}
const diskAssets = listDocsImages(join(ROOT, 'docs'));
const manifestPaths = Object.keys(ASSET_MANIFEST).sort();
const unexpectedAssets = diskAssets.filter((p) => !ASSET_MANIFEST[p]);
const missingAssets = manifestPaths.filter((p) => !diskAssets.includes(p));
check('docs/assets', 'bijective match with asset manifest (0 orphan / unexpected images)',
  unexpectedAssets.length === 0 && missingAssets.length === 0,
  unexpectedAssets.length || missingAssets.length ? `extra=[${unexpectedAssets}] missing=[${missingAssets}]` : `${diskAssets.length} assets`);

const unreferencedAssets = manifestPaths.filter((p) => !referencedAssets.has(p));
check('docs/assets', 'every asset referenced by README or docs pages',
  unreferencedAssets.length === 0,
  unreferencedAssets.length ? `unreferenced: ${unreferencedAssets.join(', ')}` : `${referencedAssets.size} referenced`);

const hashOwners = new Map();
let totalAssetBytes = 0;
for (const [relPath, spec] of Object.entries(ASSET_MANIFEST)) {
  const abs = join(ROOT, relPath);
  if (!existsSync(abs)) continue;
  const bytes = readFileSync(abs);
  totalAssetBytes += bytes.length;
  const h = sha256(bytes);
  hashOwners.set(h, [...(hashOwners.get(h) || []), relPath]);
  const info = inspectPng(bytes);
  const dimOk = info.valid && info.width === spec.width && info.height === spec.height;
  const sizeOk = bytes.length <= spec.maxBytes;
  const alphaOk = !spec.requireAlpha || (info.colorType === 6 && info.hasTransparentPixel);
  check(relPath, `PNG ${spec.width}×${spec.height}, ≤ ${(spec.maxBytes / 1024).toFixed(0)} KiB${spec.requireAlpha ? ', real alpha' : ''}`,
    dimOk && sizeOk && alphaOk,
    `${info.width}×${info.height}, ${(bytes.length / 1024).toFixed(1)} KiB, colorType=${info.colorType}, transparent=${info.hasTransparentPixel}`);
}
const dupGroups = [...hashOwners.values()].filter((g) => g.length > 1);
check('docs/assets', 'zero duplicate asset SHA256 hashes', dupGroups.length === 0,
  dupGroups.length ? dupGroups.map((g) => g.join(' == ')).join(' | ') : `${hashOwners.size} unique`);
check('docs/assets', `total asset budget ≤ ${(ASSETS_TOTAL_BUDGET / 1048576).toFixed(1)} MiB`,
  totalAssetBytes <= ASSETS_TOTAL_BUDGET,
  `${(totalAssetBytes / 1048576).toFixed(2)} MiB (${totalAssetBytes} B)`);

// ---------- Tracked secret / local state / DB guard ----------
const FORBIDDEN_TRACKED = [
  /(?:^|\/)\.env(?:\..+)?$/,
  /\.(?:key|p12|pfx|sqlite|sqlite3|db|db-wal|db-shm|db-journal|sqlite-wal|sqlite-shm|sqlite-journal|sqlite3-wal|sqlite3-shm|sqlite3-journal)$/i,
  /(?:^|\/)(?:AGENTS|GEMINI|CLAUDE|CURSOR|STATUS|SOUL|USER|MEMORY|IDENTITY|HEARTBEAT|TOPICS|TODO)\.md$/,
  /(?:^|\/)(?:\.agent-state|\.local|\.verify|\.gavex|\.agentsxco|\.tri)(?:\/|$)/
];
const ALLOWED_ENV_EXAMPLES = /\.(?:example|sample|template)$/;
if (existsSync(join(ROOT, '.git'))) {
  const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT }).toString('utf8').split('\0').filter(Boolean);
  const badTracked = tracked.filter((f) => FORBIDDEN_TRACKED.some((re) => re.test(f)) && !ALLOWED_ENV_EXAMPLES.test(f));
  check('git', 'no tracked secrets, databases, or private agent state', badTracked.length === 0,
    badTracked.length ? badTracked.join(', ') : `${tracked.length} tracked files clean`);
} else {
  check('git', 'tracked file guard skipped (no .git directory)', true, 'source archive mode');
}

const failed = results.filter((r) => !r.ok);
if (!CHECK_ONLY) {
  mkdirSync(join(ROOT, '.verify'), { recursive: true });
  writeFileSync(join(ROOT, '.verify/validate-report.json'), JSON.stringify({ at: new Date().toISOString(), total: results.length, failed: failed.length, results }, null, 2));
}
console.log(`\n${results.length - failed.length}/${results.length} static checks passed${CHECK_ONLY ? ' (--check)' : ''}`);
process.exit(failed.length ? 1 : 0);

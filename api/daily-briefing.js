const { createClient } = require('@supabase/supabase-js');

function getKSTDateStr() {
  const now = new Date();
  const kst = new Date(now.getTime() + 9 * 60 * 60 * 1000);
  return kst.toISOString().split('T')[0];
}

function parseSqlValues(valStr) {
  const values = [];
  let current = '', inQuote = false, qChar = '';
  for (let i = 0; i < valStr.length; i++) {
    const ch = valStr[i];
    if (inQuote) {
      if (ch === qChar) {
        if (i + 1 < valStr.length && valStr[i + 1] === qChar) {
          current += qChar; i++;
        } else {
          values.push(current); current = ''; inQuote = false;
          while (i + 1 < valStr.length && (valStr[i + 1] === ',' || valStr[i + 1] === ' ')) i++;
        }
      } else current += ch;
    } else {
      if (ch === "'" || ch === '"') { inQuote = true; qChar = ch; }
      else if (ch === ',') { if (current.trim()) values.push(current.trim()); current = ''; }
      else current += ch;
    }
  }
  if (current.trim()) values.push(current.trim());
  return values;
}

// 2026-12-01 Google 이 gemini-2.5-flash 를 종료함 → 12/3부터 브리핑이 멈췄던 원인.
// 무료 등급에서는 새 모델(Gemini 3 이상)의 구글 검색 한도가 0 이고, 2.5 계열은 새로 쓸 수 없음.
// 그래서 구글 뉴스 RSS(무료·키 불필요)로 최근 7일 수주 기사를 직접 모아 AI 에 넘겨 줌.
// - GEMINI_MODEL: 쓸 모델(쉼표로 여러 개, 앞이 안 되면 다음). 기본 gemini-3.5-flash-lite (무료 하루 500회)
// - GEMINI_SEARCH=1: Gemini 결제를 켰을 때만. AI 가 구글 검색도 직접 하게 함
const GEMINI_MODELS = (process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite,gemini-3.6-flash')
  .split(',').map(s => s.trim()).filter(Boolean);
const USE_SEARCH = process.env.GEMINI_SEARCH === '1';

const NEWS_QUERIES = ['시공사 선정', '수주 공사 계약', '도급계약 체결 건설', '재건축 시공사', '재개발 수주',
  '공공주택 건설공사 낙찰', '물류센터 신축 수주', '데이터센터 건설 수주', '플랜트 수주 건설', '골조 공사 수주'];

function decodeXml(t) {
  return String(t || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
    .replace(/<[^>]+>/g, '').trim();
}

async function fetchNews() {
  const seen = new Set(), items = [];
  await Promise.all(NEWS_QUERIES.map(async q => {
    try {
      const url = 'https://news.google.com/rss/search?q=' + encodeURIComponent(q + ' when:7d') + '&hl=ko&gl=KR&ceid=KR:ko';
      const r = await fetch(url, { signal: AbortSignal.timeout(15000), headers: { 'User-Agent': 'Mozilla/5.0' } });
      if (!r.ok) return;
      const xml = await r.text();
      for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
        const title = decodeXml((m[1].match(/<title>([\s\S]*?)<\/title>/) || [])[1]);
        const pub = decodeXml((m[1].match(/<pubDate>([\s\S]*?)<\/pubDate>/) || [])[1]);
        const key = title.replace(/\s+-\s+[^-]+$/, '').replace(/\s+/g, '');
        if (!title || seen.has(key)) continue;
        seen.add(key);
        const d = new Date(pub);
        items.push({ title, date: isNaN(d) ? '' : new Date(d.getTime() + 9 * 3600000).toISOString().slice(0, 10), t: isNaN(d) ? 0 : d.getTime() });
      }
    } catch (_) { /* 한 검색어 실패는 건너뜀 */ }
  }));
  return items.sort((x, y) => y.t - x.t).slice(0, 150);
}

async function callGeminiOnce(model, prompt, apiKey, timeoutMs) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
  const body = JSON.stringify({
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    ...(USE_SEARCH ? { tools: [{ google_search: {} }] } : {}),
    generationConfig: { maxOutputTokens: 8000 }
  });
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal: controller.signal });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(`${model} HTTP ${res.status}: ` + JSON.stringify(json).substring(0, 1200));
      err.status = res.status;
      throw err;
    }
    const text = json.candidates?.[0]?.content?.parts?.filter(p => p.text && !p.thought).map(p => p.text).join('\n') || '';
    if (!text) throw new Error(`${model} empty response: ` + JSON.stringify(json).substring(0, 300));
    return text;
  } catch (e) {
    if (e.name === 'AbortError') throw new Error(`${model} timeout (>${Math.round(timeoutMs / 1000)}s)`);
    throw e;
  } finally {
    clearTimeout(timeoutId);
  }
}

// 정해 둔 모델이 모두 종료/사용불가(404·400)면, Google 이 지금 제공하는 flash 계열 중 최신 모델을 찾아 씀
async function discoverModels(apiKey) {
  try {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?pageSize=200&key=${apiKey}`, { signal: AbortSignal.timeout(15000) });
    const j = await r.json();
    const ver = n => (n.match(/gemini-(\d+(?:\.\d+)?)/) || [])[1] || '0';
    return (j.models || [])
      .filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
      .map(m => m.name.replace(/^models\//, ''))
      .filter(n => /^gemini-\d+(\.\d+)?-flash(-lite)?$/.test(n))
      .sort((a, b) => (parseFloat(ver(b)) - parseFloat(ver(a))) || (a.includes('lite') ? -1 : 1))
      .filter(n => !GEMINI_MODELS.includes(n))
      .slice(0, 3);
  } catch (_) { return []; }
}

async function callGemini(prompt, apiKey, deadline) {
  const errors = [];
  const models = [...GEMINI_MODELS];
  let discovered = false;
  for (let i = 0; i < models.length; i++) {
    const model = models[i];
    for (let attempt = 1; attempt <= 2; attempt++) {
      const left = deadline - Date.now();
      if (left < 20000) throw new Error('Gemini 시간 초과: ' + errors.join(' | '));
      try {
        const text = await callGeminiOnce(model, prompt, apiKey, Math.min(120000, left - 10000));
        return { text, model };
      } catch (e) {
        errors.push(e.message || String(e));
        // 429/5xx/빈 응답/시간초과는 같은 모델로 한 번 더, 그 외(404·400 등)는 바로 다음 모델로
        const retryable = !e.status || e.status === 429 || e.status >= 500;
        if (!retryable) break;
        await new Promise(r => setTimeout(r, 5000));
      }
    }
    if (i === models.length - 1 && !discovered) {
      discovered = true;
      models.push(...await discoverModels(apiKey));
    }
  }
  throw new Error('Gemini API 실패: ' + errors.join(' | '));
}

// 실패하면 운영자 메일로 알림 (가입 알림과 같은 Resend 키 사용)
async function sendAlert(subject, text) {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) return false;
  try {
    const esc = t => String(t).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: process.env.NOTIFY_FROM || '가설파트너 알림 <onboarding@resend.dev>',
        to: [process.env.NOTIFY_EMAIL || 'fc112@naver.com'],
        subject,
        html: `<div style="font-family:'Malgun Gothic',sans-serif;max-width:560px"><div style="background:#1B1B1B;color:#fff;padding:14px 18px;border-bottom:4px solid #F2B705;font-weight:800">가설파트너 · 현장관리</div><pre style="white-space:pre-wrap;font-size:13px">${esc(text)}</pre><p><a href="https://site-manager-kappa.vercel.app/">현장관리 열기</a></p></div>`
      })
    });
    return r.ok;
  } catch (_) { return false; }
}

// AI 가 만든 SQL 은 이 표·컬럼에만 반영 (그 외 표 — 회원·권한 등 — 는 절대 건드리지 않음)
const ALLOWED_TABLE = 'sales_plan';
const ALLOWED_COLS = new Set(['category', 'region', 'site_name', 'section', 'construction_company', 'concrete_company',
  'scale', 'contract_date', 'start_date', 'memo']);
const ALLOWED_WHERE = new Set(['site_name']);

module.exports = async (req, res) => {
  // 실행 권한
  //  - 매일 아침 Vercel 예약 실행(cron)은 지금처럼 그대로 동작 (설정 변경 필요 없음)
  //  - CRON_SECRET 을 Vercel 에 넣어 두면: 그 값을 아는 요청만 실행 (더 안전)
  //  - 예전처럼 주소 뒤에 ?test=1 만 붙여 아무나 실행하던 것은 막음 → 수동 실행은 ?secret=<CRON_SECRET>
  const cronSecret = process.env.CRON_SECRET;
  const ua = String(req.headers['user-agent'] || '');
  const fromVercelCron = ua.startsWith('vercel-cron/');
  const authOk = cronSecret
    ? (req.headers['authorization'] === `Bearer ${cronSecret}` || (req.query && req.query.secret === cronSecret))
    : fromVercelCron;
  if (!authOk) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const { SUPABASE_URL, SUPABASE_SERVICE_KEY, GEMINI_API_KEY } = process.env;
  if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY || !GEMINI_API_KEY) {
    return res.status(500).json({ error: 'Missing env vars', need: ['SUPABASE_URL', 'SUPABASE_SERVICE_KEY', 'GEMINI_API_KEY'] });
  }

  const deadline = Date.now() + 280000; // vercel.json maxDuration 300초 안에서 끝내기
  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);
  // 실행 결과를 activity_logs 에 남김 (Vercel 무료 요금제는 로그가 1시간만 남아서, 실패 원인을 나중에 보려고)
  const logRun = async (action, details) => {
    try {
      await supabase.from('activity_logs').insert([{ user_name: '자동 브리핑', action_type: action, target_table: 'briefings', target_name: getKSTDateStr(), details }]);
    } catch (_) { /* 기록 실패는 무시 */ }
  };
  // 재시도 예약(?retry=1·2): 오늘 브리핑이 이미 있으면 아무것도 안 함
  const retry = String((req.query && req.query.retry) || '');
  if (retry) {
    const { data: done } = await supabase.from('briefings').select('date').eq('date', getKSTDateStr()).maybeSingle();
    if (done) return res.status(200).json({ ok: true, skipped: '오늘 브리핑 이미 있음' });
  }
  try {

    const { data: salesPlan, error: spError } = await supabase.from('sales_plan').select('*');
    if (spError) throw spError;

    const today = getKSTDateStr();
    const [y, mo, d] = today.split('-');
    const headerDate = `${y}.${mo}.${d}`;

    const contextRows = (salesPlan || []).slice(0, 40).map(s => ({
      site: s.site_name,
      company: s.construction_company,
      region: s.region,
      scale: s.scale,
      memo: (s.memo || '').substring(0, 120)
    }));

    const sevenDaysAgo = new Date();
    sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);
    const cutoffDate = sevenDaysAgo.toISOString().split('T')[0];

    const news = await fetchNews();
    if (!USE_SEARCH && news.length < 5) throw new Error('뉴스 수집 실패 (구글 뉴스 RSS ' + news.length + '건)');
    const newsBlock = news.map(n => `- ${n.date} ${n.title}`).join('\n');

    const prompt = `당신은 건설/골조(철콘) 수주 브리핑 전문 분석가입니다.
오늘 날짜: ${headerDate} (KST)

# 작업
아래 '최근 7일 뉴스 헤드라인'(구글 뉴스에서 모은 실제 기사 제목)을 근거로, 아래 EXACT 형식으로 일일 브리핑을 작성하세요.
**상세하게**, **풍부하게**, **여러 항목**을 포함해야 합니다. 짧은 답변은 거부됩니다.

# 작성 규칙
1. **[수주 현황]**: 최근 7일 누적. 오늘 신규 수주는 [NEW], 동향/변동 있는 기존 수주는 [UPDATE]. 각 항목은 반드시 줄바꿈으로 구분. 최소 8건 이상 포함.
2. **[골조 타깃 분석]**: 주요 신규 수주 건마다 시평 순위가 높은 철콘/골조 협력사를 매칭하여 추천. 각 사이트별 핵심 시공 포인트 명시.
3. **[데이터 관리]**: 원청사별 골조 파트너 목록 변동 사항. 없으면 "특이사항 없음" 명시.

# 형식 (반드시 이 구조 그대로)
\`\`\`
🏗️ 일일 브리핑 (${headerDate})

[수주 현황]
[NEW] <지역> <현장명> (<원청사>) - <날짜> [확정]
상태: <한 줄 요약>
규모: 약 <금액>억 원.

[NEW] <지역> <현장명> (<원청사>) - <날짜> [확정]
상태: <한 줄 요약>
규모: 약 <금액>억 원.

[UPDATE] <지역> <현장명> (<원청사>) - <날짜> [확정/동향]
상태: <변동 사항 요약>

(...최소 8건 이상)

(※ ${cutoffDate} 이전 데이터는 7일 경과 규칙에 따라 자동 삭제됩니다.)

[골조 타깃 분석]
<현장명> (<원청사>): <시공 특성 분석>. <추천 협력사>이(가) 유력합니다. <핵심 공법/장비 제안>.

<현장명> (<원청사>): <분석>. <추천>. <제안>.

(...주요 신규 건마다)

[데이터 관리]
<특이사항 또는 "특이사항 없음">

💾 [DB 업로드용]
UPDATE sales_plan SET memo = '[UPDATE] M/D <변동내용>' WHERE site_name = '<기존 현장명>';
INSERT INTO sales_plan (category, region, site_name, section, construction_company, scale, contract_date, memo) VALUES ('<건축/플랜트/토목>', '<지역>', '<현장명>', '<섹션>', '<원청사>', '<규모>', '${today}', '[수주] M/D 확정 [Hint: <제안내용>]') ON CONFLICT (site_name) DO UPDATE SET memo = EXCLUDED.memo;
(...신규 항목마다)
DELETE FROM sales_plan WHERE contract_date < '${cutoffDate}';
\`\`\`

# DB 컬럼 (sales_plan)
- category (건축/플랜트/토목/기타)
- region (서울/경기/인천/부산/...)
- site_name (반드시 UNIQUE)
- section (재건축/재개발/공공주택/일반건축/정비사업/에너지 등)
- construction_company (원청사)
- scale (예: '9,709억')
- contract_date (YYYY-MM-DD)
- memo

# 현재 DB에 등록된 sales_plan (최대 40건 미리보기)
${JSON.stringify(contextRows, null, 2)}

# 최근 7일 뉴스 헤드라인 (날짜는 KST, 제목 끝은 언론사)
${newsBlock}

위 헤드라인에 실제로 나온 국내 건설 수주·시공사 선정 건만 쓰세요. 헤드라인에 없는 현장·금액을 지어내지 마세요(금액이 없으면 '규모: 미공개').
해외·방산·원전 정책 기사처럼 국내 골조 영업과 무관한 건은 빼세요. 이미 DB에 있는 현장은 새 소식이 있을 때만 [UPDATE] 로 쓰세요.
이메일/리포트로 받는 수준의 **전문적인 분석 리포트**를 작성하세요.`;

    const { text: fullText, model: usedModel } = await callGemini(prompt, GEMINI_API_KEY, deadline);

    const sqlIdx = fullText.search(/💾\s*\[DB\s*업로드용\]/);
    let briefingText = sqlIdx > 0 ? fullText.substring(0, sqlIdx).trim() : fullText;
    briefingText = briefingText
      .replace(/INSERT\s+INTO\s+[\s\S]*?;\s*/gi, '')
      .replace(/UPDATE\s+\w+\s+SET\s+[\s\S]*?;\s*/gi, '')
      .replace(/DELETE\s+FROM\s+[\s\S]*?;\s*/gi, '')
      .replace(/ON\s+CONFLICT[\s\S]*?;\s*/gi, '')
      .replace(/COMMIT\s*;?/gi, '')
      .replace(/```sql[\s\S]*?```/gi, '')
      .replace(/```[\s\S]*?```/gi, '')
      .trim();

    const result = { date: today, briefing_saved: false, updates: 0, update_fails: [], inserts: 0, upserts: 0, insert_fails: [] };

    if (briefingText.length > 50) {
      const { error: brErr } = await supabase.from('briefings').upsert({
        date: today,
        raw_content: briefingText,
        updated_at: new Date().toISOString()
      }, { onConflict: 'date' });
      if (brErr) throw brErr;
      result.briefing_saved = true;
    }

    const updateRegex = /UPDATE\s+(\w+)\s+SET\s+(\w+)\s*=\s*'((?:[^']|'')*)'\s*WHERE\s+(\w+)\s*=\s*'((?:[^']|'')*)'\s*;/gi;
    let updMatch;
    while ((updMatch = updateRegex.exec(fullText)) !== null) {
      const table = updMatch[1], setCol = updMatch[2], setVal = updMatch[3].replace(/''/g, "'"), whereCol = updMatch[4], whereVal = updMatch[5].replace(/''/g, "'");
      if (table !== ALLOWED_TABLE || !ALLOWED_COLS.has(setCol) || !ALLOWED_WHERE.has(whereCol)) {
        result.update_fails.push(`skip ${table}.${setCol} (safety guard)`);
        continue;
      }
      try {
        const { data, error } = await supabase.from(table).update({ [setCol]: setVal }).eq(whereCol, whereVal).select();
        if (error) throw error;
        if (data && data.length > 0) result.updates++;
        else result.update_fails.push(whereVal);
      } catch (e) {
        result.update_fails.push(whereVal + ': ' + (e.message || e));
      }
    }

    const conflictMatch = fullText.match(/ON\s+CONFLICT\s*\((\w+)\)/i);
    const onConflictCol = conflictMatch && ALLOWED_WHERE.has(conflictMatch[1]) ? conflictMatch[1] : 'site_name';
    const cleaned = fullText.replace(/\)\s*ON\s+CONFLICT\s*\([^)]*\)\s*DO\s+UPDATE\s+SET\s+[^;]*/gi, ')');

    const insertRegex = /INSERT\s+INTO\s+(\w+)\s*\(([^)]+)\)\s*VALUES\s+([\s\S]+?)\s*;/gi;
    let ins;
    while ((ins = insertRegex.exec(cleaned)) !== null) {
      const table = ins[1];
      const columns = ins[2].split(',').map(c => c.trim().replace(/["`]/g, ''));
      if (table !== ALLOWED_TABLE) {
        result.insert_fails.push(`skip ${table} (safety guard)`);
        continue;
      }
      const allValuesStr = ins[3].trim().replace(/;$/, '').trim();

      const valueRows = [];
      let depth = 0, current = '', inQuote = false, qChar = '';
      for (let i = 0; i < allValuesStr.length; i++) {
        const ch = allValuesStr[i];
        if (inQuote) {
          current += ch;
          if (ch === qChar) {
            if (i + 1 < allValuesStr.length && allValuesStr[i + 1] === qChar) current += allValuesStr[++i];
            else inQuote = false;
          }
        } else if (ch === "'" || ch === '"') { inQuote = true; qChar = ch; current += ch; }
        else if (ch === '(') { if (depth === 0) current = ''; else current += ch; depth++; }
        else if (ch === ')') { depth--; if (depth === 0) valueRows.push(current); else current += ch; }
        else if (depth > 0) current += ch;
      }

      for (const valStr of valueRows) {
        const values = parseSqlValues(valStr);
        if (columns.length !== values.length) continue;
        const row = {};
        columns.forEach((col, idx) => {
          let v = values[idx];
          if (v && v.toUpperCase && v.toUpperCase() === 'NULL') v = null;
          row[col] = v;
        });
        // 허용된 컬럼만 남김
        Object.keys(row).forEach(k => { if (!ALLOWED_COLS.has(k)) delete row[k]; });
        if (!row.site_name) continue;

        try {
          if (onConflictCol && row[onConflictCol]) {
            const { data: existing } = await supabase.from(table).select('id').eq(onConflictCol, row[onConflictCol]).maybeSingle();
            if (existing) {
              const upd = { ...row }; delete upd[onConflictCol];
              const { error } = await supabase.from(table).update(upd).eq(onConflictCol, row[onConflictCol]);
              if (error) throw error;
              result.upserts++;
            } else {
              const { error } = await supabase.from(table).insert([row]);
              if (error) throw error;
              result.inserts++;
            }
          } else {
            const { error } = await supabase.from(table).insert([row]);
            if (error) throw error;
            result.inserts++;
          }
        } catch (e) {
          result.insert_fails.push((row.site_name || 'unknown') + ': ' + (e.message || e));
        }
      }
    }

    result.deleted = 0;
    result.delete_fails = [];
    const deleteRegex = /DELETE\s+FROM\s+(\w+)\s+WHERE\s+(\w+)\s*<\s*'(\d{4}-\d{2}-\d{2})'\s*;/gi;
    let del;
    while ((del = deleteRegex.exec(fullText)) !== null) {
      const table = del[1], col = del[2], dateVal = del[3];
      if (table !== 'sales_plan' || !/date/i.test(col)) {
        result.delete_fails.push(`skip ${table}.${col} (safety guard)`);
        continue;
      }
      try {
        const { data, error } = await supabase.from(table).delete().lt(col, dateVal).select('id');
        if (error) throw error;
        result.deleted += (data ? data.length : 0);
      } catch (e) {
        result.delete_fails.push(`${table}.${col}<${dateVal}: ` + (e.message || e));
      }
    }

    await logRun('briefing_ok', { model: usedModel, news: news.length, inserts: result.inserts, upserts: result.upserts, updates: result.updates, deleted: result.deleted });
    return res.status(200).json({ ok: true, ...result, gemini_length: fullText.length, model: usedModel, news: news.length });
  } catch (e) {
    const errText = String(e.message || e).substring(0, 1500);
    const next = { '': '09:30', '1': '12:00', '2': '' }[retry];
    const mailed = await sendAlert(`[현장관리] 자동 브리핑 실패 (${getKSTDateStr()}${retry ? ' 재시도 ' + retry : ''})`,
      `오늘 자동 브리핑(신규 현장 수집)이 실패했습니다.\n${next ? '오늘 ' + next + ' 에 자동으로 다시 시도합니다.' : '오늘 마지막 재시도까지 실패했습니다. 확인이 필요합니다.'}\n\n원인:\n${errText}`);
    await logRun('briefing_fail', { error: errText, retry, mailed });
    return res.status(500).json({ error: e.message, stack: e.stack });
  }
};

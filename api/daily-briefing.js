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
// 무료 등급에서는 Gemini 3 이상 모델의 구글 검색(그라운딩) 한도가 0 이라, 검색 무료인 gemini-2.5-flash-lite 를 먼저 씀.
// (Gemini 결제를 켜면 GEMINI_MODEL=gemini-3.6-flash 처럼 Vercel 환경변수로 바꿀 수 있음)
// 앞 모델이 안 되면 다음 모델로 자동 전환.
const GEMINI_MODELS = (process.env.GEMINI_MODEL || 'gemini-2.5-flash-lite,gemini-3.6-flash')
  .split(',').map(s => s.trim()).filter(Boolean);

async function callGeminiOnce(model, prompt, apiKey, timeoutMs) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
  const body = JSON.stringify({
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    tools: [{ google_search: {} }],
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

async function callGemini(prompt, apiKey, deadline) {
  const errors = [];
  for (const model of GEMINI_MODELS) {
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
  }
  throw new Error('Gemini API 실패: ' + errors.join(' | '));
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

    const prompt = `당신은 건설/골조(철콘) 수주 브리핑 전문 분석가입니다.
오늘 날짜: ${headerDate} (KST)

# 작업
오늘자 국내 건설/수주 뉴스를 Google Search로 폭넓게 조사하여, 아래 EXACT 형식으로 일일 브리핑을 작성하세요.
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

위 데이터를 참고하되, 오늘자 최신 뉴스(Google Search)에서 발굴한 신규 수주 건을 반드시 포함하세요.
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

    await logRun('briefing_ok', { model: usedModel, inserts: result.inserts, upserts: result.upserts, updates: result.updates, deleted: result.deleted });
    return res.status(200).json({ ok: true, ...result, gemini_length: fullText.length, model: usedModel });
  } catch (e) {
    await logRun('briefing_fail', { error: String(e.message || e).substring(0, 1500) });
    return res.status(500).json({ error: e.message, stack: e.stack });
  }
};

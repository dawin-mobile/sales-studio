// ============================================================
//  calendar.gs
//  【役割】スタッフ個人のGoogleカレンダーにシフト予定を自動登録する
//
//  シフト表を読み込み、各スタッフのGoogleカレンダーに
//  「【シフト】◯◯店」として登録します。
//  シフトがない日は既存の予定を自動削除します。
//  スタッフのGoogleアカウントはスタッフ情報シートのAA列から取得します。
//
//  ⚠️ このファイルを編集・pushする人へ（2026-09-17 追記）
//    push の前に必ず clasp pull（または clone）で本番の最新を取り込むこと。
//    2026-09に、手元の古いコードからの push でこのファイルが旧版に巻き戻り、
//    九州スタッフのシフトが関東の社員のカレンダーに入る事故が起きた。
//    下の「2026-09-01 改修」のコメントが消えていたら、巻き戻っている。
//    2026-12-02 にも同じ巻き戻り（福岡シートを読む・部分一致・毎回全削除の版）が
//    見つかり、この版に戻した。2回目。
//
//  【自動実行】同期は1日1回・17時に固定（2026-09-17・橋本）
//    毎日17時  → syncWeeklyStaffCalendar()  … 今日から30日分（2026-12-02 に7日→30日・橋本）
//  【手動実行】
//    syncRecentStaffCalendar() … 今日から3日分だけ同期（トリガーには登録していない）
//    testSyncSingleStaff() … 特定1名だけで動作確認（名前を書き換えて実行）
//    runSync()             … 特定月のTalknoteデータを手動でDBへ反映
//    ※ 手動実行は必ず shohei.hashimoto@m.dawin.co.jp で。
//      別アカウントだと全員「Action not allowed」で失敗する。
//
//  ── 2026-09-01 改修 ────────────────────────────────────────
//  以前は「社員1人×1日ごと」にシフト表を丸ごと読み直していたため、
//  実行が347秒かかり上限360秒でタイムアウトし、後半の社員が
//  同期されないまま終わっていた。以下の3点で処理量を減らした。
//    ① シフト表は最初に1回だけ読み、メモリ上の索引から引く
//    ② カレンダーの読み取りも社員ごとに1回（期間まとめて取得）
//    ③ 前回と同じ内容の予定は削除も再作成もしない
//  ③により、手で作った予定が毎朝消える問題と、毎朝の更新通知も止まる。
//
//  あわせて名前の照合を、部分一致から
//  **スタッフ情報シートF列（シフト上の名前）との完全一致**に変えた。
//  詳細は lookupShift_() のコメントを参照。
// ============================================================

// カレンダー同期が読むシフト表のシート。
// 九州（福岡）は対象外にしている（2026-09-01）。理由は2つ。
//   ① 九州スタッフのカレンダー同期は不要（橋本さん判断）
//   ② 東京シートに載っていない日に福岡シートまで探しに行き、
//      名前の部分一致で別人のシフトを拾う誤爆が起きていた
//      （例：9/3に木原さんへ「イオンモール筑紫野」が入った）
// DAWIN.shiftSheetNames は Sales Studio 側の同期でも使うのでそのまま。
// ここだけ別に持つ。九州も対象にしたくなったら '【福岡】' を足す。
const CALENDAR_SHEET_SUFFIXES = ['【東京】'];

// シフト表のセルには、人名以外もたくさん入っている
// （「管理費」「未定」「場所」、曜日、複数名の連記など）。
// notifications.gs と同じ判定に、カレンダー用の追加ワードを足して弾く。
//   例：「木原or馬塲希望」→ 部分一致で木原さんの予定になってしまうので除外
const CALENDAR_EXTRA_IGNORE_WORDS = ['希望', 'or'];

/** そのセルが「1人のスタッフ名」として扱えるか */
function isStaffNameCell_(name, config) {
  if (!name || name.length <= 1) return false;          // 曜日の「木」など1文字を弾く
  if (/^[0-9０-９.]+$/.test(name)) return false;         // 数字だけのセル
  if (config.shiftIgnoreWords.some(function(w) { return name.indexOf(w) !== -1; })) return false;
  if (CALENDAR_EXTRA_IGNORE_WORDS.some(function(w) { return name.indexOf(w) !== -1; })) return false;
  if (config.ignoreSuffixes.some(function(s) { return name.slice(-s.length) === s; })) return false;
  return true;
}

/**
 * 今日から30日分を同期する（毎日17時の定期同期）
 * 日数は 2026-12-02 に橋本さんが 7日→30日 に決めた。変えない。
 * 関数名はトリガーに登録済みのため「Weekly」のまま残している。
 */
function syncWeeklyStaffCalendar() {
  syncStaffCalendar_(30, '30日');
}

/** 今日から3日分だけ同期する（手動用。2026-09-17にトリガーから外した） */
function syncRecentStaffCalendar() {
  syncStaffCalendar_(3, '直近');
}

/** カレンダー同期の本体 */
function syncStaffCalendar_(dayCount, label) {
  const config   = DAWIN;
  const staffMap = getStaffMapWithCalendar_(config);
  const today    = new Date();

  const dates = [];
  for (let i = 0; i < dayCount; i++) {
    dates.push(new Date(today.getFullYear(), today.getMonth(), today.getDate() + i));
  }

  // ① シフト表は最初に1回だけ読む
  const shiftIndex = buildShiftIndex_(config, dates);

  // 完全一致にしたことで拾えなくなったセルがないか、ログに出しておく
  warnAboutUnmatchedCells_(shiftIndex, staffMap);

  let successCount = 0;
  let skipCount    = 0;
  let changedCount = 0;

  for (const [staffName, calendarId] of Object.entries(staffMap)) {
    if (!calendarId) continue;
    try {
      const plan = dates.map(function(d) {
        return { date: d, shiftInfo: lookupShift_(shiftIndex, d, staffName) };
      });
      changedCount += applyCalendarPlan_(calendarId, plan);
      successCount++;
    } catch (e) {
      Logger.log('❌ ' + staffName + 'さんの同期に失敗: ' + e.message);
      skipCount++;
    }
  }

  Logger.log('【' + label + '同期 完了 ' + dayCount + '日分】 成功: ' + successCount
           + '名 / 失敗・スキップ: ' + skipCount + '名 / 予定の増減: ' + changedCount + '件');
}

// ============================================================
//  シフト表の読み込み（1回だけ）
// ============================================================

/** 日付キー（isSameDate_ と同じ「同じ日か」の判定をキー化したもの） */
function dateKey_(d) {
  return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
}

/**
 * 対象日ぶんのシフト表を読み込んで、日付ごとの索引を作る
 * 戻り値: { '2026-9-1': [{ names:[...], location:'', timeVal:'' }, ...], ... }
 */
function buildShiftIndex_(config, dates) {
  const index  = {};
  const wanted = {};
  dates.forEach(function(d) {
    const k = dateKey_(d);
    wanted[k] = true;
    index[k]  = [];
  });

  let ss;
  try {
    ss = SpreadsheetApp.openById(config.shiftSheetId);
  } catch (e) {
    Logger.log('❌ シフト表を開けませんでした: ' + e.message);
    return index;
  }

  // 対象期間が月をまたぐ場合に備えて、必要な「年月」を重複なく集める
  const months = [];
  dates.forEach(function(d) {
    const ym = Utilities.formatDate(d, 'Asia/Tokyo', 'yy') + '年'
             + Utilities.formatDate(d, 'Asia/Tokyo', 'M')  + '月';
    if (months.indexOf(ym) === -1) months.push(ym);
  });

  // 対象は【東京】のみ（CALENDAR_SHEET_SUFFIXES のコメント参照）
  months.forEach(function(ym) {
    CALENDAR_SHEET_SUFFIXES.forEach(function(base) {
      const sheet = ss.getSheetByName(ym + base);
      if (sheet) collectShiftRows_(sheet, config, wanted, index);
    });
  });

  return index;
}

/** 1枚のシートを読み、対象日の行だけを索引に積む */
function collectShiftRows_(sheet, config, wanted, index) {
  const data = sheet.getDataRange().getValues();

  // ヘッダー行を特定（スタッフが入る列・店舗列・時間列）
  let activeCols = [], storeColIdx = 3, timeColIdx = 4;
  for (let r = 0; r < Math.min(10, data.length); r++) {
    const row = data[r];
    let tempCols = [], tempStoreIdx = 3, tempTimeIdx = 4;
    for (let c = 0; c < row.length; c++) {
      const cleanVal = String(row[c])
        .replace(/[０-９]/g, function(s) { return String.fromCharCode(s.charCodeAt(0) - 0xFEE0); })
        .replace(/\s+/g, '');
      if (config.targetHeaderNames.includes(cleanVal)) tempCols.push(c);
      if (cleanVal === '店舗') tempStoreIdx = c;
      if (cleanVal === '時間') tempTimeIdx  = c;
    }
    if (tempCols.length > 0) {
      activeCols = tempCols; storeColIdx = tempStoreIdx; timeColIdx = tempTimeIdx;
      break;
    }
  }
  if (activeCols.length === 0) return;

  let currentShiftDate = null;
  for (const row of data) {
    if (Object.prototype.toString.call(row[0]) === '[object Date]') currentShiftDate = row[0];
    else if (row[0] !== '') currentShiftDate = null;
    if (!currentShiftDate) continue;

    const key = dateKey_(currentShiftDate);
    if (!wanted[key]) continue;

    index[key].push({
      // 人名として扱えないセルは空にして、照合の対象から外す
      names: activeCols.map(function(c) {
        const n = normalizeName_(row[c]);
        return isStaffNameCell_(n, config) ? n : '';
      }),
      location: String(row[storeColIdx]).trim(),
      timeVal:  String(row[timeColIdx]).trim(),
    });
  }
}

/**
 * 索引から、その日そのスタッフのシフトを引く（最初に一致した行を採用）
 *
 * 照合はスタッフ情報シートF列（見出し「シフト上の名前」）との **完全一致**。
 * 以前は helpers.gs の isNameMatch_()（部分一致）を使っていたが、
 * `'木原'.includes('原')` のような取り違えが構造的に起きる。
 * 実際にF列には「原」さんがいて、部分一致のままだと木原・杉原・相原の
 * シフトが全部その人のカレンダーに入る状態だった（2026-09-01に変更）。
 *
 * 完全一致に変えても、AA列にアドレスがある14名の予定は1件も変わらないことを
 * 26年8月・9月の東京シートで確認済み。
 * 表記ゆれで拾えなくなる分は warnAboutUnmatchedCells_() がログに出す。
 *
 * isNameMatch_() 自体は変更していない。通知・催促（notifications.gs / helpers.gs）は
 * 部分一致で拾う方が都合がよいため、カレンダー同期の照合だけを差し替えている。
 */
function lookupShift_(index, date, staffName) {
  const rows = index[dateKey_(date)];
  if (!rows) return null;

  for (const r of rows) {
    for (const cellName of r.names) {
      if (cellName !== staffName) continue;
      if (!r.location) return null; // 店舗名が空なら予定は作らない

      let startHour = 10, endHour = 18;
      if (r.timeVal === '11' || r.timeVal.indexOf('11:') === 0) { startHour = 11; endHour = 19; }

      return {
        location: r.location,
        start: new Date(date.getFullYear(), date.getMonth(), date.getDate(), startHour, 0, 0),
        end:   new Date(date.getFullYear(), date.getMonth(), date.getDate(), endHour,   0, 0),
      };
    }
  }
  return null;
}

/**
 * 表記ゆれの検知。
 *
 * F列と完全一致しないが、部分一致はする——というセルを洗い出してログに出す。
 * 例：スタッフ情報のF列が「鈴木幸」なのに、シフト表に「鈴木」と書かれている場合。
 * 完全一致にした結果その人の予定が黙って入らなくなるので、気づけるようにしている。
 *
 * ここでは予定を作らない。シフト表の書き方を直すか、F列を合わせるかの判断材料。
 * 対象はAA列にアドレスがある人だけ（＝カレンダー同期の対象者）。
 */
function warnAboutUnmatchedCells_(index, staffMap) {
  const known    = Object.keys(staffMap);
  const seen     = {};
  const suspects = [];

  Object.keys(index).forEach(function(key) {
    index[key].forEach(function(r) {
      r.names.forEach(function(n) {
        if (!n || seen[n] || staffMap[n]) return;  // 空・確認済み・完全一致はスキップ
        seen[n] = true;
        const hits = known.filter(function(s) { return isNameMatch_(n, s); });
        if (hits.length) suspects.push('   「' + n + '」→ ' + hits.join('、') + ' の表記ゆれ？');
      });
    });
  });

  if (suspects.length) {
    Logger.log('⚠️ シフト表に、スタッフ情報F列と完全一致しないセルがあります（予定は作っていません）');
    suspects.forEach(function(s) { Logger.log(s); });
  }
}

// ============================================================
//  カレンダーへの反映（社員ごとに1回だけ読む／差分だけ書く）
// ============================================================

/**
 * 1人ぶんの予定を、あるべき状態に合わせる
 * plan: [{ date: Date, shiftInfo: {location,start,end}|null }, ...]
 * 戻り値: 実際に削除・作成した件数
 */
function applyCalendarPlan_(calendarId, plan) {
  const calendar = CalendarApp.getCalendarById(String(calendarId).trim());
  if (!calendar) {
    throw new Error('Action not allowed (権限がないか、アドレスが間違っています)');
  }

  const first = plan[0].date;
  const last  = plan[plan.length - 1].date;
  const rangeStart = new Date(first.getFullYear(), first.getMonth(), first.getDate(),  0,  0,  0);
  const rangeEnd   = new Date(last.getFullYear(),  last.getMonth(),  last.getDate(),  23, 59, 59);

  // ② カレンダーの読み取りは期間まとめて1回
  const existing = {};
  calendar.getEvents(rangeStart, rangeEnd).forEach(function(ev) {
    if (ev.getTitle().indexOf('【シフト】') === -1) return;
    const key = dateKey_(ev.getStartTime());
    if (!existing[key]) existing[key] = [];
    existing[key].push(ev);
  });

  let changed = 0;

  plan.forEach(function(p) {
    const evs   = existing[dateKey_(p.date)] || [];
    const info  = p.shiftInfo;
    const title = (info && info.location) ? '【シフト】' + info.location : null;

    // ③ 前回と同じ内容なら何もしない
    if (title && evs.length === 1
        && evs[0].getTitle() === title
        && evs[0].getStartTime().getTime() === info.start.getTime()
        && evs[0].getEndTime().getTime()   === info.end.getTime()) {
      return;
    }

    evs.forEach(function(ev) { ev.deleteEvent(); changed++; });
    if (title) {
      calendar.createEvent(title, info.start, info.end);
      changed++;
    }
  });

  return changed;
}

/** スタッフ情報（AA列）からGoogleアカウントを取得する */
function getStaffMapWithCalendar_(config) {
  const ss    = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(config.idSheetName);
  if (!sheet) return {};
  const m    = {};
  const data = sheet.getDataRange().getValues();
  for (let i = 1; i < data.length; i++) {
    const shiftName  = normalizeName_(data[i][5]);    // F列: シフト名
    const calendarId = String(data[i][26]).trim();    // AA列: カレンダーアドレス
    if (shiftName && calendarId.includes('@')) m[shiftName] = calendarId;
  }
  return m;
}


// ============================================================
//  運用サポート用（動作確認・トラブルシューティング）
// ============================================================

/** 特定のスタッフ1名のみ同期テストを行う */
function testSyncSingleStaff() {
  const config          = DAWIN;
  const targetStaffName = '中村'; // ← テストしたい名前に書き換えて実行

  const staffMap   = getStaffMapWithCalendar_(config);
  const calendarId = staffMap[targetStaffName];

  if (!calendarId) {
    Logger.log('❌ ' + targetStaffName + 'さんのGoogleアカウント（AA列）が見つかりません。');
    return;
  }
  Logger.log('▶ ' + targetStaffName + 'さんの同期テストを開始します（送信先: ' + calendarId + '）');

  const today = new Date();
  const dates = [];
  for (let i = 0; i < 7; i++) {
    dates.push(new Date(today.getFullYear(), today.getMonth(), today.getDate() + i));
  }

  const shiftIndex = buildShiftIndex_(config, dates);
  const plan = dates.map(function(d) {
    return { date: d, shiftInfo: lookupShift_(shiftIndex, d, targetStaffName) };
  });

  plan.forEach(function(p) {
    const day = Utilities.formatDate(p.date, 'JST', 'MM/dd');
    if (p.shiftInfo) {
      Logger.log('  ' + day + ': ' + p.shiftInfo.location + ' (' + p.shiftInfo.start.getHours() + '時開始)');
    } else {
      Logger.log('  ' + day + ': シフトなし（クリア）');
    }
  });

  try {
    const changed = applyCalendarPlan_(calendarId, plan);
    Logger.log('✅ テスト完了。予定の増減: ' + changed + '件');
  } catch (e) {
    Logger.log('❌ エラー: ' + e.message);
  }
}

// 特定月のTalknoteデータを手動でDBへ反映する
function runSync() {
  syncTalknote('2026-04'); // ← 対象月を変更して実行
}
function diagCalendarAccess() {
  Logger.log('実行アカウント: ' + Session.getEffectiveUser().getEmail());
  const m = getStaffMapWithCalendar_(DAWIN);
  Object.keys(m).forEach(function(n) {
    let r;
    try { r = CalendarApp.getCalendarById(String(m[n]).trim()) ? 'OK' : 'NG（開けない）'; }
    catch (e) { r = 'エラー: ' + e.message; }
    Logger.log(n + ' → ' + r);
  });
}
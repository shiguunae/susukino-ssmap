// SSMAP バックアップ受け口（Googleスプレッドシート用 Apps Script）
// 使い方は SETUP.md「スプレッドシートへの自動バックアップ」を参照
const TOKEN = "ここに合言葉を入れる"; // Cloudflareの BACKUP_TOKEN と同じ文字列にする

function doPost(e) {
  const d = JSON.parse(e.postData.contents);
  if (d.token !== TOKEN) return ContentService.createTextOutput("ng");
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  for (const name of Object.keys(d.sheets)) {
    const rows = d.sheets[name];
    let sh = ss.getSheetByName(name) || ss.insertSheet(name);
    sh.clearContents();
    if (rows.length) sh.getRange(1, 1, rows.length, rows[0].length).setValues(rows);
    sh.setFrozenRows(1);
  }
  let log = ss.getSheetByName("履歴") || ss.insertSheet("履歴");
  log.appendRow([new Date(), d.reason, d.count + "店舗"]);
  return ContentService.createTextOutput("ok");
}

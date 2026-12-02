// SSMAP バックアップ受け口（Googleスプレッドシート用 Apps Script）
// 使い方は SETUP.md「スプレッドシートへの自動バックアップ」を参照
const TOKEN = "ここに合言葉を入れる"; // Cloudflareの BACKUP_TOKEN と同じ文字列にする

function doPost(e) {
  const d = JSON.parse(e.postData.contents);
  if (d.token !== TOKEN) return ContentService.createTextOutput("ng");
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  if (d.images) { // アップロードされた写真をGoogleドライブに保存
   try {
    const it = DriveApp.getFoldersByName("SSMAP写真バックアップ");
    const folder = it.hasNext() ? it.next() : DriveApp.createFolder("SSMAP写真バックアップ");
    for (const im of d.images) {
      const fname = im.key.replace(/\//g, "_");
      if (folder.getFilesByName(fname).hasNext()) continue;
      folder.createFile(Utilities.newBlob(Utilities.base64Decode(im.data), "image/jpeg", fname));
    }
    return ContentService.createTextOutput("ok");
   } catch (err) { return ContentService.createTextOutput("error: " + err.message); }
  }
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

// ドライブの許可を出すための関数（エディタで一度だけ「実行」します）
function authorize() { DriveApp.getRootFolder(); }

/* 表示タグの自動作成（src/lib.js の derive と同じ規則） */
function deriveTags(ja) {
  var j = {};
  var isOk = function (t) { return /^可/.test(t || ""); };
  var unk = function (t) { return !t || /要確認/.test(t); };
  var parts = [];
  if (isOk(ja.cardText)) parts.push("カード");
  if (isOk(ja.emoneyText)) parts.push("電子マネー");
  if (isOk(ja.qrText)) parts.push("QRコード");
  if (parts.length === 0) j.tag1 = [ja.cardText, ja.emoneyText, ja.qrText].every(unk) ? "要確認（お問い合わせください）" : "キャッシュレス非対応";
  else j.tag1 = parts.join("・") + "決済対応";
  j.tag2 = ja.smokeText || "";
  var c = (ja.closedText || "").trim();
  if (!c) j.tag3 = "";
  else if (/要確認/.test(c)) j.tag3 = c;
  else if (/無休/.test(c)) j.tag3 = "無休";
  else if (/不定休/.test(c)) j.tag3 = "不定休";
  else j.tag3 = c.replace(/曜日/g, "曜").replace(/定休日?$/, "") + (/休$/.test(c) ? "" : "休");
  var m = (ja.seatValue || "").match(/全\s*(\d+)\s*席/) || (ja.seatValue || "").match(/(\d+)/);
  j.tag4 = m ? "全" + m[1] + "席" : (ja.seatValue || "");
  j.tag5 = ja.privateRoom || "";
  return j;
}

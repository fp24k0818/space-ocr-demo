/* 納品書OCRデモ — フロントエンド（ビルドなし・素のスクリプト） */
(function () {
  "use strict";

  // ---- 定数 ------------------------------------------------------------
  var ENDPOINT = "/api/ocr";
  var REPLAY_ENDPOINT = "/api/replay";
  // 明細の列名（「座標なし」「印字」の表示で使う）
  var FIELD_LABELS = { code: "商品コード", name: "品名", qty: "数量", unit_price: "単価", amount: "金額" };
  // 表示画像と data.image の縦横比の許容差。これを超えたら枠を描かない（座標系の違う画像に枠を重ねない）
  var ASPECT_TOLERANCE = 0.01;
  // ドキュメント「画像サイズと応答時間」より:
  //   JSONボディの上限は 28MB。base64 はファイルの約1.33倍になるので元画像で約20MB相当まで送れる。
  //   さらに 32MiB 超はAPIに届く前に Google Cloud 側で遮断され、応答がJSONではなくHTMLの413になる。
  // ここでは元画像 20MB を上限にして、その経路に入らないようにしている。
  var MAX_SEND_BYTES = 20000000;
  // ブラウザ側のタイムアウトは、必ずサーバー側の最大所要時間より長くする。
  // サーバーは OCR 最大120秒（wrangler.jsonc の OCR_TIMEOUT_MS・リトライなし）＋
  // 発注データ読みと Sheets 書き込みで、合わせて約127秒。ここを短くすると、
  // サーバーが処理を完遂して Sheets に登録しているのに画面だけが先に諦める
  // （2026-08-25 に 90秒 で実際に起きた）。
  var CLIENT_TIMEOUT_MS = 150000;
  var JPEG_QUALITIES = [0.85, 0.75, 0.65];
  // ドキュメントに「クライアント側で縮小するなら長辺 4000px が目安」と明記されている
  // （サーバー側も大きな写真は長辺4000pxに縮小してから読む）。これ以上小さくすると、
  // 読み取り精度を自分で落としながらAPIの性能を測ることになる。
  // 応答時間は画像サイズにほぼ比例する（公称 p50 7.2秒 / p90 10.5秒）ので、
  // 4000pxを超える写真だけを縮小して、それ以下はそのまま送る。
  var LONG_SIDE_PRIMARY = 4000;
  var LONG_SIDE_RETRY = 3000;

  var STAGE_LABELS = {
    resizing: "リサイズ中",
    sending: "送信中",
    // 上限の秒数はここに書かない（サーバー設定を変えるたびに古くなるため）。
    // 待ち時間の目安は OCR_NOTE の実測値で示す。
    extracting: "抽出中",
    verifying: "検算・突合中",
    sheets: "Sheets登録中",
    done: "完了"
  };
  var OCR_NOTE = "32項目で実測27秒前後";

  // ---- DOM参照 -----------------------------------------------------------
  var form = document.getElementById("ocr-form");
  var fileInput = document.getElementById("file-input");
  var fileNameEl = document.getElementById("file-name");
  var imageMetaEl = document.getElementById("image-meta");
  var metaOriginalEl = document.getElementById("meta-original");
  var metaSendEl = document.getElementById("meta-send");
  var resizeErrorEl = document.getElementById("resize-error");
  var thumbWrap = document.getElementById("thumb-wrap");
  var thumbImg = document.getElementById("thumb");
  var submitBtn = document.getElementById("submit-btn");
  var stageIndicator = document.getElementById("stage-indicator");
  var stageTextEl = document.getElementById("stage-text");

  var fatalErrorEl = document.getElementById("fatal-error");
  var fatalErrorTitleEl = document.getElementById("fatal-error-title");
  var fatalErrorDetailEl = document.getElementById("fatal-error-detail");
  var fatalErrorMetaEl = document.getElementById("fatal-error-meta");

  var resultSection = document.getElementById("result");
  var slipKvEl = document.getElementById("slip-kv");
  var slipIssuesEl = document.getElementById("slip-issues");
  var healthKvEl = document.getElementById("health-kv");
  var notesListEl = document.getElementById("notes-list");
  var rowsTbodyEl = document.getElementById("rows-tbody");
  var sheetsKvEl = document.getElementById("sheets-kv");
  var sheetsHeadingEl = document.getElementById("sheets-heading");
  var overlayWrap = document.getElementById("overlay-wrap");
  var overlayImg = document.getElementById("overlay-img");
  var overlayBoxesEl = document.getElementById("overlay-boxes");
  var overlayNoteEl = document.getElementById("overlay-note");

  var replayForm = document.getElementById("replay-form");
  var replayJsonInput = document.getElementById("replay-json");
  var replayJsonNameEl = document.getElementById("replay-json-name");
  var replayImageInput = document.getElementById("replay-image");
  var replayImageNameEl = document.getElementById("replay-image-name");
  var replayBtn = document.getElementById("replay-btn");

  // ---- 状態 --------------------------------------------------------------
  var inFlight = false; // 二重送信防止の唯一の真実。disabled/aria-busyはこの写し
  var preparedImage = null; // { blob, base64, width, height, quality, srcWidth, srcHeight }
  var thumbObjectUrl = null;
  var replayObjectUrl = null; // 「保存済み応答で確認」で選んだ元画像の objectURL
  var currentStage = null;
  var elapsedSeconds = 0;
  var elapsedTimer = null;
  var elapsedStartedAt = 0;

  // ---- 小さなユーティリティ ------------------------------------------------

  function fmtNum(n) {
    if (typeof n !== "number" || Number.isNaN(n)) return "—";
    return n.toLocaleString("ja-JP");
  }

  function fmtText(s) {
    if (s === undefined || s === null || s === "") return "—";
    return String(s);
  }

  function fmtKB(bytes) {
    if (typeof bytes !== "number" || Number.isNaN(bytes)) return "—";
    return Math.round(bytes / 1024) + "KB";
  }

  function clearChildren(el) {
    while (el.firstChild) el.removeChild(el.firstChild);
  }

  function appendCell(tr, text, className) {
    var td = document.createElement("td");
    td.textContent = text;
    if (className) td.className = className;
    tr.appendChild(td);
  }

  function renderKvList(container, pairs) {
    clearChildren(container);
    for (var i = 0; i < pairs.length; i++) {
      var dt = document.createElement("dt");
      dt.textContent = pairs[i][0];
      var dd = document.createElement("dd");
      dd.textContent = pairs[i][1];
      container.appendChild(dt);
      container.appendChild(dd);
    }
  }

  function issueSeverityClass(issue) {
    return issue && issue.severity === "block" ? "issue-block" : "issue-warn";
  }

  function renderIssueList(container, issues) {
    clearChildren(container);
    if (!issues || issues.length === 0) {
      container.hidden = true;
      return;
    }
    container.hidden = false;
    for (var i = 0; i < issues.length; i++) {
      var issue = issues[i];
      var li = document.createElement("li");
      li.className = issueSeverityClass(issue);
      li.textContent =
        issue && issue.message ? String(issue.message) : issue && issue.code ? String(issue.code) : "—";
      container.appendChild(li);
    }
  }

  function renderNotesList(container, notes) {
    clearChildren(container);
    if (!notes || notes.length === 0) {
      container.hidden = true;
      return;
    }
    container.hidden = false;
    for (var i = 0; i < notes.length; i++) {
      var note = notes[i] || {};
      var li = document.createElement("li");
      li.className = "issue-warn";

      var strong = document.createElement("strong");
      strong.textContent = fmtText(note.issue);
      li.appendChild(strong);

      var pathSpan = document.createElement("span");
      pathSpan.className = "note-path";
      pathSpan.textContent = " (" + fmtText(note.path) + ")";
      li.appendChild(pathSpan);

      if (note.description) {
        var descDiv = document.createElement("div");
        descDiv.className = "note-desc";
        descDiv.textContent = String(note.description);
        li.appendChild(descDiv);
      }
      container.appendChild(li);
    }
  }

  function rowStateLabel(state) {
    if (state === "ok") return "OK";
    if (state === "ng") return "要確認";
    if (state === "excluded") return "対象外";
    return fmtText(state);
  }

  function rowStateClass(state) {
    if (state === "ok") return "row-ok";
    if (state === "ng") return "row-ng";
    if (state === "excluded") return "row-excluded";
    return "";
  }

  // 3状態（登録可 / 要確認 / 対象外）。伝票レベルが NG だと state: "ok" の行も要確認に回るので、
  // 色と語は state ではなく、verify が register / review のどちらに入れたか（overlay.rows[].disposition）で決める
  function dispositionLabel(d) {
    if (d === "register") return "登録可";
    if (d === "review") return "要確認";
    if (d === "excluded") return "対象外";
    return fmtText(d);
  }

  function dispositionClass(d) {
    if (d === "register") return "row-ok";
    if (d === "review") return "row-ng";
    if (d === "excluded") return "row-excluded";
    return "";
  }

  function slipStateLabel(state) {
    if (state === "ok") return "登録可";
    if (state === "ng") return "要確認";
    return fmtText(state);
  }

  function arithLabel(row) {
    if (!row) return "—";
    if (row.state === "excluded") return "対象外";
    var amount = row.amount;
    var expected = row.expectedAmount;
    if (typeof amount !== "number" || typeof expected !== "number") return "—";
    var diff = amount - expected;
    if (diff === 0) return "一致";
    return "不一致（差 " + diff.toLocaleString("ja-JP") + "円）";
  }

  // ---- 段階表示・経過秒カウンタ --------------------------------------------
  // 固定文言のみを表示する。偽の進捗率バーは出さない。

  function renderStage() {
    if (!currentStage) {
      stageIndicator.hidden = true;
      return;
    }
    stageIndicator.hidden = false;
    var label = STAGE_LABELS[currentStage] || currentStage;
    if (currentStage === "resizing") {
      stageTextEl.textContent = label + "…";
    } else if (currentStage === "done") {
      stageTextEl.textContent = label + "（経過 " + elapsedSeconds + "秒）";
    } else {
      stageTextEl.textContent = label + "… 経過 " + elapsedSeconds + "秒（" + OCR_NOTE + "）";
    }
  }

  function setStage(key) {
    currentStage = key;
    renderStage();
  }

  function startElapsedTimer() {
    // 経過秒は開始時刻からの実時間で出す。
    // setInterval のたびに +1 する書き方だと、重い処理中やタブが非アクティブのときに
    // ブラウザが tick を間引くので値が実際より小さくなる
    // （実測: 28.4秒かかった処理で21秒しかカウントされなかった）。
    elapsedStartedAt = Date.now();
    elapsedSeconds = 0;
    stopElapsedTimer();
    elapsedTimer = setInterval(function () {
      elapsedSeconds = Math.round((Date.now() - elapsedStartedAt) / 1000);
      renderStage();
    }, 1000);
  }

  function stopElapsedTimer() {
    // 停止時にも実時間で締める（最後の tick と実際の完了時刻のずれを残さない）
    if (elapsedStartedAt) {
      elapsedSeconds = Math.round((Date.now() - elapsedStartedAt) / 1000);
    }
    if (elapsedTimer) {
      clearInterval(elapsedTimer);
      elapsedTimer = null;
    }
  }

  // ---- エラー表示 ---------------------------------------------------------

  function hideFatalError() {
    fatalErrorEl.hidden = true;
    fatalErrorTitleEl.textContent = "";
    fatalErrorDetailEl.textContent = "";
    fatalErrorMetaEl.textContent = "";
  }

  function showFatalError(title, detail, meta) {
    fatalErrorTitleEl.textContent = title || "";
    fatalErrorDetailEl.textContent = detail || "";
    fatalErrorMetaEl.textContent = meta || "";
    fatalErrorEl.hidden = false;
  }

  function handleApiError(status, data, raw) {
    var err = data && data.error;
    if (err) {
      var metaParts = [];
      if (err.code) metaParts.push("code: " + err.code);
      if (err.requestId) metaParts.push("requestId: " + err.requestId);
      if (typeof err.status === "number") metaParts.push("status: " + err.status);
      showFatalError(
        err.message ? String(err.message) : "エラーが発生しました",
        "",
        metaParts.join(" / ")
      );
    } else {
      showFatalError(
        "HTTP " + status + " エラー",
        (raw || "").slice(0, 200),
        ""
      );
    }
  }

  function showTimeoutMessage() {
    // 秒数は CLIENT_TIMEOUT_MS から作る（文言と設定を2箇所に持たない）
    showFatalError(
      "応答がありません（" + Math.round(CLIENT_TIMEOUT_MS / 1000) + "秒経過）",
      "サーバ側の処理は完了している可能性があります。Sheetsの登録タブを確認してください。",
      ""
    );
  }

  function showNetworkError(err) {
    showFatalError(
      "通信エラーが発生しました",
      err && err.message ? String(err.message) : String(err),
      ""
    );
  }

  // ---- 画像リサイズ ---------------------------------------------------------
  // ① EXIF回転を適用してデコード → ② 長辺4000pxまで縮小（拡大はしない）
  // ③ Canvasへ描画してJPEGエンコード → ④ 品質を段階的に下げて容量調整
  // ⑤ それでも超えるならエラー → ⑥ base64化

  function drawAndEncode(bitmap, w, h, quality) {
    if (typeof OffscreenCanvas !== "undefined") {
      var offCanvas = new OffscreenCanvas(w, h);
      var offCtx = offCanvas.getContext("2d");
      offCtx.drawImage(bitmap, 0, 0, w, h);
      return offCanvas.convertToBlob({ type: "image/jpeg", quality: quality });
    }
    // OffscreenCanvas 非対応環境向けフォールバック
    return new Promise(function (resolve, reject) {
      var canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      var ctx = canvas.getContext("2d");
      ctx.drawImage(bitmap, 0, 0, w, h);
      canvas.toBlob(
        function (blob) {
          if (blob) resolve(blob);
          else reject(new Error("画像のエンコードに失敗しました"));
        },
        "image/jpeg",
        quality
      );
    });
  }

  function encodeAtLongSide(bitmap, longSide) {
    var srcW = bitmap.width;
    var srcH = bitmap.height;
    var scale = Math.min(1, longSide / Math.max(srcW, srcH)); // 拡大はしない
    var w = Math.max(1, Math.round(srcW * scale));
    var h = Math.max(1, Math.round(srcH * scale));

    var i = 0;
    function tryNext() {
      var quality = JPEG_QUALITIES[i];
      return drawAndEncode(bitmap, w, h, quality).then(function (blob) {
        if (blob.size <= MAX_SEND_BYTES || i === JPEG_QUALITIES.length - 1) {
          return { blob: blob, width: w, height: h, quality: quality };
        }
        i += 1;
        return tryNext();
      });
    }
    return tryNext();
  }

  function blobToBase64(blob) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () {
        var result = String(reader.result || "");
        var idx = result.indexOf(",");
        resolve(idx >= 0 ? result.slice(idx + 1) : result);
      };
      reader.onerror = function () {
        reject(reader.error || new Error("画像の読み込みに失敗しました"));
      };
      reader.readAsDataURL(blob);
    });
  }

  function decodeBitmap(file) {
    if (typeof createImageBitmap !== "function") {
      return Promise.reject(new Error("このブラウザは画像処理に対応していません"));
    }
    // iPhone写真のEXIF回転を必ず適用する
    return createImageBitmap(file, { imageOrientation: "from-image" }).catch(function () {
      return createImageBitmap(file);
    });
  }

  function resizeImage(file) {
    var srcWidth = 0;
    var srcHeight = 0;
    var bitmap = null;

    return decodeBitmap(file)
      .then(function (bmp) {
        bitmap = bmp;
        srcWidth = bitmap.width;
        srcHeight = bitmap.height;
        return encodeAtLongSide(bitmap, LONG_SIDE_PRIMARY);
      })
      .then(function (result) {
        if (result.blob.size <= MAX_SEND_BYTES) return result;
        return encodeAtLongSide(bitmap, LONG_SIDE_RETRY);
      })
      .then(function (result) {
        if (bitmap && typeof bitmap.close === "function") bitmap.close();
        if (result.blob.size > MAX_SEND_BYTES) {
          throw new Error("画像を小さくしてください");
        }
        return blobToBase64(result.blob).then(function (base64) {
          return {
            blob: result.blob,
            base64: base64,
            width: result.width,
            height: result.height,
            quality: result.quality,
            srcWidth: srcWidth,
            srcHeight: srcHeight
          };
        });
      });
  }

  // ---- ボタン／入力の状態同期 -----------------------------------------------

  function updateBusyUI(busy) {
    submitBtn.disabled = busy || !preparedImage;
    submitBtn.setAttribute("aria-busy", busy ? "true" : "false");
    fileInput.disabled = busy;
    // 「保存済み応答で確認」側も同じ inFlight で止める（2経路の同時送信を作らない）
    var hasReplayJson = !!(replayJsonInput.files && replayJsonInput.files[0]);
    replayBtn.disabled = busy || !hasReplayJson;
    replayBtn.setAttribute("aria-busy", busy ? "true" : "false");
    replayJsonInput.disabled = busy;
    replayImageInput.disabled = busy;
  }

  // ---- 結果表示 ----------------------------------------------------------

  function resetResultUI() {
    resultSection.hidden = true;
    clearChildren(slipKvEl);
    clearChildren(healthKvEl);
    clearChildren(sheetsKvEl);
    clearChildren(rowsTbodyEl);
    clearChildren(notesListEl);
    clearChildren(slipIssuesEl);
    sheetsHeadingEl.textContent = "登録結果";
    clearOverlay();
  }

  // ---- 確認画面（判定枠のオーバーレイ） ------------------------------------
  // 枠は明細の行単位（cells["items[N]"] の box）。値の位置ではなく判定結果を示す。
  // 座標系は data.image。box はサーバ側で data.image のピクセルに直してあるので、
  // ここでは data.image に対する割合（%）で置く。表示サイズが変わっても追随する。
  // 座標が無い行・セルには何も描かない（推定位置に枠を置かない）。

  function clearOverlay() {
    clearChildren(overlayBoxesEl);
    overlayWrap.hidden = true;
    overlayNoteEl.hidden = true;
    overlayNoteEl.textContent = "";
    overlayImg.onload = null;
    overlayImg.onerror = null;
    overlayImg.removeAttribute("src");
    overlayWrap.style.maxWidth = "";
  }

  function setOverlayNote(lines) {
    if (!lines || lines.length === 0) {
      overlayNoteEl.hidden = true;
      overlayNoteEl.textContent = "";
      return;
    }
    overlayNoteEl.textContent = lines.join(" / ");
    overlayNoteEl.hidden = false;
  }

  // 画像の枠とテーブルの行は同じ data-row で結び、片方にマウスが乗ったら両方を強調する
  function setRowActive(index, on) {
    var sel = '[data-row="' + index + '"]';
    var els = document.querySelectorAll("#rows-tbody tr" + sel + ", #overlay-boxes .ovl-box" + sel);
    for (var i = 0; i < els.length; i++) {
      if (on) els[i].classList.add("is-active");
      else els[i].classList.remove("is-active");
    }
  }

  function attachRowHover(el, index) {
    el.addEventListener("mouseenter", function () {
      setRowActive(index, true);
    });
    el.addEventListener("mouseleave", function () {
      setRowActive(index, false);
    });
  }

  function renderOverlay(data, baseImageUrl) {
    var overlay = data.overlay;
    var image = data.image;
    clearChildren(overlayBoxesEl);
    overlayImg.onload = null;
    overlayImg.onerror = null;

    if (!overlay || !Array.isArray(overlay.rows)) {
      overlayWrap.hidden = true;
      setOverlayNote([]);
      return;
    }
    var rows = overlay.rows;
    var notes = [];
    var noboxRows = 0;
    rows.forEach(function (r) {
      if (r && Array.isArray(r.noboxFields) && r.noboxFields.length > 0) noboxRows += 1;
    });
    var noboxNote =
      noboxRows > 0
        ? "座標なしのセルがある行: " + noboxRows + " 行（表に印を付けています。画像には描きません）"
        : null;

    if (!baseImageUrl) {
      overlayWrap.hidden = true;
      notes.push("画像が選ばれていないため枠は表示しません（表の色と「座標なし」の印だけ確認できます）");
      if (noboxNote) notes.push(noboxNote);
      setOverlayNote(notes);
      return;
    }
    if (!image || !image.width || !image.height) {
      overlayWrap.hidden = true;
      setOverlayNote(["応答に data.image が無いため枠を表示しません"]);
      return;
    }

    overlayWrap.hidden = false;
    var drawn = false;
    function draw() {
      if (drawn) return; // complete 済みの即時呼び出しと onload の二重描画を防ぐ
      drawn = true;
      clearChildren(overlayBoxesEl);
      var nw = overlayImg.naturalWidth;
      var nh = overlayImg.naturalHeight;
      if (!nw || !nh) {
        setOverlayNote(["画像を読み込めなかったため枠を表示しません"]);
        return;
      }
      // 入れ物の幅を画像の実寸までに抑える（拡大しない）。入れ物＝画像の矩形なので枠の % がそのまま効く
      overlayWrap.style.maxWidth = nw + "px";
      // 表示している画像が data.image と同じ向き・比率でなければ、座標系が合わないので描かない
      var shown = nw / nh;
      var expected = image.width / image.height;
      if (Math.abs(shown - expected) / expected > ASPECT_TOLERANCE) {
        notes.push(
          "画像の縦横比が応答の data.image（" + image.width + "×" + image.height +
            "）と一致しないため枠を表示しません（画像 " + nw + "×" + nh + "）"
        );
        if (noboxNote) notes.push(noboxNote);
        setOverlayNote(notes);
        return;
      }
      var drawnCount = 0;
      rows.forEach(function (r) {
        if (!r || !r.box) return; // 行の座標が無い → 描かない（推定しない）
        var div = document.createElement("div");
        div.className = "ovl-box ovl-" + r.disposition;
        div.setAttribute("data-row", String(r.index));
        div.style.left = (r.box.x / image.width) * 100 + "%";
        div.style.top = (r.box.y / image.height) * 100 + "%";
        div.style.width = (r.box.w / image.width) * 100 + "%";
        div.style.height = (r.box.h / image.height) * 100 + "%";
        var badge = document.createElement("span");
        badge.className = "ovl-badge";
        badge.textContent = String(r.index + 1);
        div.appendChild(badge);
        attachRowHover(div, r.index);
        overlayBoxesEl.appendChild(div);
        drawnCount += 1;
      });
      if (drawnCount < rows.length) {
        notes.push("枠なしの行: " + (rows.length - drawnCount) + " 行（行の座標が返っていません）");
      }
      if (noboxNote) notes.push(noboxNote);
      setOverlayNote(notes);
    }
    overlayImg.onload = draw;
    overlayImg.onerror = function () {
      overlayWrap.hidden = true;
      setOverlayNote(["画像を読み込めなかったため枠を表示しません"]);
    };
    overlayImg.src = baseImageUrl;
    if (overlayImg.complete && overlayImg.naturalWidth > 0) draw();
  }

  // printed_text を添える条件: 要確認・対象外の行は printed のある全セル、登録可の行は values と食い違うセルだけ。
  // 全セル常時表示はしない（読む量が増えるだけで判断の材料にならない）
  function shouldShowPrinted(ov, field) {
    if (ov.disposition === "review" || ov.disposition === "excluded") return true;
    return Array.isArray(ov.mismatchFields) && ov.mismatchFields.indexOf(field) >= 0;
  }

  // 値セル。座標が無いセルには「座標なし」の印、条件を満たすセルには OCR パスが読んだ字形（印字）を添える
  function appendValueCell(tr, field, text, ov) {
    var td = document.createElement("td");
    td.appendChild(document.createTextNode(text));
    if (ov) {
      if (Array.isArray(ov.noboxFields) && ov.noboxFields.indexOf(field) >= 0) {
        var mark = document.createElement("span");
        mark.className = "nobox";
        mark.textContent = "座標なし";
        td.appendChild(mark);
      }
      var printed = ov.printed && typeof ov.printed[field] === "string" ? ov.printed[field] : null;
      if (printed !== null && shouldShowPrinted(ov, field)) {
        var small = document.createElement("small");
        small.className = "printed";
        small.textContent = "印字: " + printed;
        td.appendChild(small);
      }
    }
    tr.appendChild(td);
  }

  function renderRowsTable(rows, overlay) {
    clearChildren(rowsTbodyEl);
    if (!rows || rows.length === 0) {
      var tr = document.createElement("tr");
      var td = document.createElement("td");
      td.colSpan = 10;
      td.className = "empty-cell";
      td.textContent = "明細がありません";
      tr.appendChild(td);
      rowsTbodyEl.appendChild(tr);
      return;
    }
    // overlay.rows を index で引けるようにする（overlay の無い古い応答でも動くよう空で受ける）
    var overlayByIndex = {};
    var overlayRows = overlay && Array.isArray(overlay.rows) ? overlay.rows : [];
    overlayRows.forEach(function (r) {
      if (r && typeof r.index === "number") overlayByIndex[r.index] = r;
    });

    rows.forEach(function (row, i) {
      row = row || {};
      var index = typeof row.index === "number" ? row.index : i;
      var ov = overlayByIndex[index] || null;
      var tr = document.createElement("tr");
      tr.setAttribute("data-row", String(index));
      // disposition があればそれで色分け。無い（古い応答）なら従来どおり state で
      var cls = ov ? dispositionClass(ov.disposition) : rowStateClass(row.state);
      if (cls) tr.className = cls;

      // # 列: index は 0 始まりなので表示は 1 始まり（要確認シートの行番号と揃える）。
      // 画像の枠と同じ色のバッジにして対応が一目で分かるようにする
      var numTd = document.createElement("td");
      var badge = document.createElement("span");
      badge.className = "row-badge" + (ov ? " badge-" + ov.disposition : "");
      badge.textContent = String(index + 1);
      numTd.appendChild(badge);
      if (ov && ov.box === null) {
        var noFrame = document.createElement("span");
        noFrame.className = "nobox";
        noFrame.textContent = "枠なし";
        numTd.appendChild(noFrame);
      }
      tr.appendChild(numTd);

      appendValueCell(tr, "code", fmtText(row.code), ov);
      appendValueCell(tr, "name", fmtText(row.name), ov);
      appendValueCell(tr, "qty", fmtNum(row.qty), ov);
      appendValueCell(tr, "unit_price", fmtNum(row.unit_price), ov);
      appendValueCell(tr, "amount", fmtNum(row.amount), ov);
      appendCell(tr, arithLabel(row));
      appendCell(tr, fmtText(row.matchLabel));
      appendCell(tr, ov ? dispositionLabel(ov.disposition) : rowStateLabel(row.state), "state-cell");

      var issuesTd = document.createElement("td");
      var issues = Array.isArray(row.issues) ? row.issues : [];
      var noboxFields = ov && Array.isArray(ov.noboxFields) ? ov.noboxFields : [];
      // 行自体は OK（block なし）なのに要確認に回った行は、伝票レベルの問題（小計不一致・発注番号不信など）が原因。
      // 理由が空欄だと「なぜ要確認なのか」が分からないので明示する
      var slipLevelReview = !!(ov && ov.disposition === "review" && row.state === "ok");
      if (slipLevelReview) {
        var slipSpan = document.createElement("span");
        slipSpan.className = "issue-warn";
        slipSpan.textContent = "伝票全体の要確認による（「伝票の問題」を参照）";
        issuesTd.appendChild(slipSpan);
      }
      if (noboxFields.length > 0) {
        if (slipLevelReview) issuesTd.appendChild(document.createElement("br"));
        var nb = document.createElement("span");
        nb.className = "nobox";
        nb.textContent =
          "座標なし: " +
          noboxFields
            .map(function (f) {
              return FIELD_LABELS[f] || f;
            })
            .join(", ");
        issuesTd.appendChild(nb);
      }
      if (issues.length === 0 && noboxFields.length === 0 && !slipLevelReview) {
        issuesTd.textContent = "—";
      } else {
        issues.forEach(function (issue, idx) {
          if (idx > 0 || noboxFields.length > 0 || slipLevelReview) issuesTd.appendChild(document.createElement("br"));
          var span = document.createElement("span");
          span.className = issueSeverityClass(issue);
          span.textContent = issue && issue.message ? String(issue.message) : "—";
          issuesTd.appendChild(span);
        });
      }
      tr.appendChild(issuesTd);
      attachRowHover(tr, index);
      rowsTbodyEl.appendChild(tr);
    });
  }

  // baseImageUrl: 枠を重ねる画像の objectURL。/api/ocr なら送信した（向き補正済みの）blob、
  // /api/replay なら選んだ元画像。無ければ枠は描かず表だけ出す
  function renderResult(data, baseImageUrl) {
    var slip = data.slip || {};
    var verdict = data.verdict || {};
    var arith = verdict.arith || {};
    var health = verdict.health || {};
    var rows = Array.isArray(verdict.rows) ? verdict.rows : [];
    var slipIssues = Array.isArray(verdict.slipIssues) ? verdict.slipIssues : [];
    var notes = Array.isArray(data.notes) ? data.notes : [];
    var sheets = data.sheets || {};
    var register = sheets.register || {};
    var review = sheets.review || {};
    var timings = data.timings || {};

    var issueDate =
      slip.issue_date_printed
        ? fmtText(slip.issue_date) + "（印字: " + slip.issue_date_printed + "）"
        : fmtText(slip.issue_date);

    renderKvList(slipKvEl, [
      ["納品書番号", fmtText(slip.slip_no)],
      ["発注番号", fmtText(slip.order_no)],
      ["発行日", issueDate],
      ["納品元", fmtText(slip.vendor)],
      [
        "明細合計",
        fmtNum(arith.rowSum) +
          " / 印字小計 " +
          fmtNum(arith.printedSubtotal) +
          " / 差 " +
          fmtNum(arith.diff) +
          "（許容±" + fmtNum(arith.tolerance) + "円）"
      ],
      [
        "消費税",
        "印字 " +
          fmtNum(typeof arith.taxPrinted === "number" ? arith.taxPrinted : slip.tax) +
          "（参考: 切り捨て試算 " +
          fmtNum(arith.taxExpected) +
          "） ※税は検算対象外"
      ],
      ["判定", slipStateLabel(verdict.slipState)],
      ["伝票の問題", fmtNum(slipIssues.length) + "件"]
    ]);
    // 宣言が効いていない（label_unresolved / type_coerced）の全文は「API健全性」の notes に出す。
    // 同じ英文を「伝票の問題」にも全文で出すと2か所に長文が並ぶので、ここは件数だけにする
    var declarationIssues = slipIssues.filter(function (i) {
      return i && i.code === "declaration_inert";
    });
    var otherSlipIssues = slipIssues.filter(function (i) {
      return !(i && i.code === "declaration_inert");
    });
    if (declarationIssues.length > 0) {
      otherSlipIssues.push({
        severity: "warn",
        message: "宣言が効いていない項目: " + declarationIssues.length + "件（全文は「API健全性」の notes）"
      });
    }
    renderIssueList(slipIssuesEl, otherSlipIssues);

    renderKvList(healthKvEl, [
      [
        "宣言/返却/枠検出/検証",
        "declared " +
          fmtNum(health.declared) +
          " / returned " +
          fmtNum(health.returned) +
          " / boxed " +
          fmtNum(health.boxed) +
          " / verified " +
          fmtNum(health.verified)
      ],
      ["flagged", fmtNum(health.flaggedCount) + "件"],
      ["notes", fmtNum(notes.length) + "件"],
      ["応答", typeof timings.ocrMs === "number" ? (timings.ocrMs / 1000).toFixed(1) + "秒" : "—"],
      ["再送", fmtNum(Math.max(0, (typeof timings.attempts === "number" ? timings.attempts : 1) - 1)) + "回"]
    ]);
    renderNotesList(notesListEl, notes);

    renderRowsTable(rows, data.overlay);

    if (data.mode === "replay") {
      // ドライラン: Sheets には書き込んでいないので「登録される予定」の内訳を出す
      var planned = data.planned || {};
      sheetsHeadingEl.textContent = "登録予定（Sheets には書き込んでいません）";
      renderKvList(sheetsKvEl, [
        ["登録予定", fmtNum(planned.register) + "行"],
        ["要確認", fmtNum(planned.review) + "行"],
        ["対象外", fmtNum(planned.excluded) + "行"]
      ]);
    } else {
      sheetsHeadingEl.textContent = "登録結果";
      renderKvList(sheetsKvEl, [
        ["登録", fmtNum(register.updatedRows) + "行"],
        ["要確認", fmtNum(review.updatedRows) + "行"]
      ]);
    }

    renderOverlay(data, baseImageUrl || null);

    resultSection.hidden = false;
  }

  // ---- ファイル選択ハンドラ --------------------------------------------------

  fileInput.addEventListener("change", function () {
    var file = fileInput.files && fileInput.files[0];

    resetResultUI();
    hideFatalError();
    preparedImage = null;
    submitBtn.textContent = "読み取って登録する";
    resizeErrorEl.hidden = true;
    imageMetaEl.hidden = true;
    thumbWrap.hidden = true;
    updateBusyUI(false);

    if (!file) {
      fileNameEl.textContent = "未選択";
      return;
    }
    fileNameEl.textContent = file.name;
    setStage("resizing");

    resizeImage(file)
      .then(function (result) {
        preparedImage = result;
        metaOriginalEl.textContent = result.srcWidth + "×" + result.srcHeight + " / " + fmtKB(file.size);
        metaSendEl.textContent =
          result.width +
          "×" +
          result.height +
          " / JPEG q" +
          Math.round(result.quality * 100) +
          " / " +
          fmtKB(result.blob.size);
        imageMetaEl.hidden = false;

        if (thumbObjectUrl) URL.revokeObjectURL(thumbObjectUrl);
        thumbObjectUrl = URL.createObjectURL(result.blob);
        thumbImg.src = thumbObjectUrl;
        thumbWrap.hidden = false;
      })
      .catch(function (err) {
        preparedImage = null;
        resizeErrorEl.textContent = err && err.message ? err.message : "画像を小さくしてください";
        resizeErrorEl.hidden = false;
      })
      .finally(function () {
        setStage(null);
        updateBusyUI(false);
      });
  });

  // ---- 送信処理（二重送信防止つき） -----------------------------------------

  function finishRun(success) {
    inFlight = false;
    stopElapsedTimer();
    updateBusyUI(false);
    if (success) {
      submitBtn.textContent = "もう一度読み取る";
      setStage("done");
    } else {
      setStage(null);
    }
  }

  form.addEventListener("submit", function (e) {
    e.preventDefault();

    // 二重送信防止：inFlight を唯一の真実とする。disabled/aria-busyはその写し
    if (inFlight) return;
    if (!preparedImage) return;

    inFlight = true;
    hideFatalError();
    updateBusyUI(true);
    startElapsedTimer();
    setStage("sending");

    var controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    var timeoutId = setTimeout(function () {
      if (controller) controller.abort();
    }, CLIENT_TIMEOUT_MS);

    var fetchOptions = {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ image: preparedImage.base64, imageType: "base64" })
    };
    if (controller) fetchOptions.signal = controller.signal;

    var fetchPromise = fetch(ENDPOINT, fetchOptions);
    // 送信直後に「抽出中」へ切り替える（fetchの前後でしか段階を切り替えられないため）
    setStage("extracting");

    fetchPromise
      .then(function (res) {
        return res.text().then(function (raw) {
          setStage("verifying");
          var data = null;
          try {
            data = JSON.parse(raw);
          } catch (parseErr) {
            data = null;
          }
          setStage("sheets");

          window.__lastResponse = data !== null ? data : raw;

          if (!res.ok || (data && data.error)) {
            handleApiError(res.status, data, raw);
            finishRun(false);
            return;
          }
          if (!data) {
            handleApiError(res.status, null, raw);
            finishRun(false);
            return;
          }

          renderResult(data, thumbObjectUrl);
          finishRun(true);
        });
      })
      .catch(function (err) {
        if (err && err.name === "AbortError") {
          showTimeoutMessage();
        } else {
          showNetworkError(err);
        }
        finishRun(false);
      })
      .finally(function () {
        clearTimeout(timeoutId);
      });
  });

  // ---- 保存済み応答で確認（スキャン消費ゼロ） ------------------------------
  // space ocr は呼ばず、保存済みの応答 JSON をそのまま /api/replay に送る。
  // サーバは検算・突合だけを行い、Sheets には書き込まない（登録される予定の行が返る）。
  // 元画像を選べば、同じ描画経路で枠を重ねる。

  function readFileAsText(file) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () {
        resolve(String(reader.result || ""));
      };
      reader.onerror = function () {
        reject(reader.error || new Error("ファイルの読み込みに失敗しました"));
      };
      reader.readAsText(file);
    });
  }

  replayJsonInput.addEventListener("change", function () {
    var f = replayJsonInput.files && replayJsonInput.files[0];
    replayJsonNameEl.textContent = f ? f.name : "未選択";
    updateBusyUI(false);
  });

  replayImageInput.addEventListener("change", function () {
    var f = replayImageInput.files && replayImageInput.files[0];
    replayImageNameEl.textContent = f ? f.name : "未選択（枠は表示されません）";
  });

  replayForm.addEventListener("submit", function (e) {
    e.preventDefault();
    if (inFlight) return;
    var jsonFile = replayJsonInput.files && replayJsonInput.files[0];
    if (!jsonFile) return;
    var imageFile = replayImageInput.files && replayImageInput.files[0];

    inFlight = true;
    hideFatalError();
    resetResultUI();
    updateBusyUI(true);

    readFileAsText(jsonFile)
      .then(function (text) {
        var parsed;
        try {
          parsed = JSON.parse(text);
        } catch (parseErr) {
          var jsonErr = new Error("JSONを解釈できませんでした: " + jsonFile.name);
          jsonErr.isJsonError = true;
          throw jsonErr;
        }
        if (replayObjectUrl) {
          URL.revokeObjectURL(replayObjectUrl);
          replayObjectUrl = null;
        }
        if (imageFile) replayObjectUrl = URL.createObjectURL(imageFile);
        return fetch(REPLAY_ENDPOINT, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(parsed)
        });
      })
      .then(function (res) {
        return res.text().then(function (raw) {
          var data = null;
          try {
            data = JSON.parse(raw);
          } catch (parseErr) {
            data = null;
          }
          window.__lastResponse = data !== null ? data : raw;
          if (!res.ok || (data && data.error)) {
            handleApiError(res.status, data, raw);
            return;
          }
          if (!data) {
            handleApiError(res.status, null, raw);
            return;
          }
          renderResult(data, replayObjectUrl);
        });
      })
      .catch(function (err) {
        if (err && err.isJsonError) showFatalError(err.message, "", "");
        else showNetworkError(err);
      })
      .finally(function () {
        inFlight = false;
        updateBusyUI(false);
      });
  });

  // ---- 離脱防止 ------------------------------------------------------------

  window.addEventListener("beforeunload", function (e) {
    if (inFlight) {
      e.preventDefault();
      e.returnValue = "";
    }
  });
})();

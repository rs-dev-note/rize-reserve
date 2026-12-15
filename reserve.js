const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

/**
 * Discord通知ヘルパー
 */
async function notifyDiscord(message) {
  const webhookUrl = process.env.DISCORD_WEBHOOK_URL;
  if (!webhookUrl) return;
  try {
    await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: message })
    });
  } catch (err) {
    console.error('Discord通知失敗:', err);
  }
}

/**
 * 開始時刻（"HH:mm"）をメンズリゼフォームの選択肢（oclock01〜03）へ自動変換
 * 選択肢:
 *  - "10:00～12:00"
 *  - "12:00～14:00"
 *  - "15:00～18:00"
 *  - "18:00～20:00"
 *  - "希望時間なし"
 */
function mapTimeSlot(startTime) {
  if (!startTime) return '希望時間なし';
  const [hStr, mStr] = startTime.split(':');
  const totalMinutes = Number(hStr) * 60 + Number(mStr);

  if (totalMinutes >= 10 * 60 && totalMinutes < 12 * 60) return '10:00～12:00';
  if (totalMinutes >= 12 * 60 && totalMinutes < 14 * 60) return '12:00～14:00';
  if (totalMinutes >= 15 * 60 && totalMinutes < 18 * 60) return '15:00～18:00';
  if (totalMinutes >= 18 * 60 && totalMinutes <= 20 * 60) return '18:00～20:00';
  return '希望時間なし';
}

/**
 * 日付文字列（"YYYY-MM-DD"）をフォームのDatepicker形式（"YYYY/MM/DD"）に変換
 * ※メンズリゼのjQuery UI Datepicker標準フォーマットは "yy/mm/dd"（例: 2026/12/25）
 */
function formatDateForRize(dateStr) {
  return dateStr.replace(/-/g, '/');
}

(async () => {
  const candidates = JSON.parse(process.env.CANDIDATES_JSON || '[]');
  const isDryRun = process.env.DRY_RUN === 'true';
  const formUrl = process.env.RIZE_FORM_URL || 'https://www.mens-rize.com/members/reserve/';

  // Secretsから取得する個人情報・設定値
  const clinicName = process.env.CLINIC_NAME || '京都河原町院';
  const patientId  = process.env.PATIENT_ID;
  const userName   = process.env.USER_NAME;
  const userKana   = process.env.USER_KANA;
  const userTel    = process.env.USER_TEL;
  const userEmail  = process.env.USER_EMAIL;
  // 麻酔設定: "none"（麻酔なし） または "cream"（麻酔クリーム・院外塗布・ヒゲ脱毛）
  const anesthesiaMode = process.env.ANESTHESIA_MODE || 'none';

  if (!patientId || !userName || !userKana || !userTel || !userEmail) {
    console.error('必須の個人情報Secrets（PATIENT_ID, USER_NAME, USER_KANA, USER_TEL, USER_EMAIL）が不足しています。');
    process.exit(1);
  }

  if (candidates.length === 0) {
    console.log('候補日時が空のため終了します。');
    process.exit(0);
  }

  // フォーム上は第一〜第三希望がすべて必須(validate[required])のため、
  // 候補が3件未満の場合は最後の候補を補完して3枠埋める
  const paddedCandidates = [...candidates];
  while (paddedCandidates.length < 3) {
    paddedCandidates.push(paddedCandidates[paddedCandidates.length - 1]);
  }

  const ssDir = path.join(__dirname, 'screenshots');
  if (!fs.existsSync(ssDir)) fs.mkdirSync(ssDir, { recursive: true });

  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    locale: 'ja-JP',
    timezoneId: 'Asia/Tokyo',
    viewport: { width: 1280, height: 1400 }
  });
  const page = await context.newPage();

  try {
    console.log(`アクセス開始: ${formUrl} (DRY_RUN=${isDryRun})`);
    await page.goto(formUrl, { waitUntil: 'networkidle', timeout: 30000 });

    // 1. ご希望の院を選択（option value="京都河原町院" を持つselectを自動特定）
    const clinicSelect = page.locator(`.iinBox select:has(option[value="${clinicName}"])`).first();
    await clinicSelect.selectOption({ value: clinicName });
    // ページ側のJS（js/script.js）が hidden の #clinic_name 等を更新するのを少し待つ
    await page.waitForTimeout(500);

    // 2. カルテNo・氏名・ふりがな・電話番号・メールアドレス
    await page.fill('input[name="carte"]', patientId);
    await page.fill('input[name="name"]', userName);
    await page.fill('input[name="name2"]', userKana);
    await page.fill('input[name="tel"]', userTel);
    await page.fill('input[name="email"]', userEmail);

    // 3. ご予約の内容：「コースの施術予約」を選択
    await page.locator('#subsequent-treatments').check({ force: true });
    await page.waitForTimeout(300);

    // 4. 第一希望〜第三希望の日付と時間帯を入力
    for (let i = 0; i < 3; i++) {
      const rank = i + 1; // 1, 2, 3
      const c = paddedCandidates[i];
      const formattedDate = formatDateForRize(c.date);
      const timeSlot = mapTimeSlot(c.startTime);

      console.log(`第${rank}希望セット: ${formattedDate} / ${timeSlot} (元データ: ${c.startTime})`);

      // readonly属性を外してDatepickerと同じ形式で値をセットし、changeイベントを発火
      const dateSelector = `#form${rank}`;
      await page.evaluate(({ sel, val }) => {
        const el = document.querySelector(sel);
        if (el) {
          el.removeAttribute('readonly');
          el.value = val;
          el.dispatchEvent(new Event('change', { bubbles: true }));
        }
      }, { sel: dateSelector, val: formattedDate });

      // 時間帯セレクトボックス（oclock01, oclock02, oclock03）
      const timeSelector = `select[name="oclock0${rank}"]`;
      await page.selectOption(timeSelector, { value: timeSlot });
    }

    // 5. ご希望のプラン：「ヒゲ脱毛（3部位）」をチェック
    // ※アコーディオンが閉じていてもDOM上のcheckboxを直接checkできるよう force: true を指定
    await page.locator('#parts_hige3').check({ force: true });
    await page.waitForTimeout(300);

    // 6. 麻酔の使用（レーザー脱毛）
    if (anesthesiaMode === 'cream') {
      await page.locator('#anesthesia-cream').check({ force: true });
      await page.waitForTimeout(300);
      await page.locator('#out-of-hospital-application').check({ force: true }); // 院外塗布
      await page.locator('#parts_masui_face').check({ force: true });            // ヒゲ脱毛
    } else {
      await page.locator('#no-anesthesia').check({ force: true });
    }

    await page.waitForTimeout(500);
    await page.screenshot({ path: path.join(ssDir, '01_filled_form.png'), fullPage: true });

    // 7. 「入力内容を確認する」ボタンをクリックして check.php へ遷移
    console.log('確認画面（check.php）へ送信します...');
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'networkidle', timeout: 15000 }).catch(() => null),
      page.locator('input.btn_submit[type="submit"]').click()
    ]);

    await page.screenshot({ path: path.join(ssDir, '02_confirm_page.png'), fullPage: true });

    // 遷移できたか確認（jQuery validationEngine で止まっていないかチェック）
    const currentUrl = page.url();
    console.log(`現在のURL: ${currentUrl}`);
    if (!currentUrl.includes('check.php')) {
      throw new Error('入力確認画面（check.php）へ遷移できませんでした。入力バリデーションエラーの可能性があります（02_confirm_page.pngを確認してください）。');
    }

    // 8. 最終送信処理（DRY_RUN時はここで停止）
    if (isDryRun) {
      console.log('DRY_RUN=true のため、確認画面のスクリーンショット保存で停止しました。');
      return;
    }

    // check.php 上の最終送信ボタンをクリック
    const finalSubmitBtn = page.locator('input[type="submit"], button[type="submit"]').filter({ hasText: /送信|予約|完了/ }).first();
    const fallbackSubmitBtn = page.locator('form input[type="submit"]').last();

    const targetBtn = (await finalSubmitBtn.count() > 0) ? finalSubmitBtn : fallbackSubmitBtn;
    if (await targetBtn.count() === 0) {
      throw new Error('確認画面上の最終送信ボタンが見つかりませんでした。');
    }

    await Promise.all([
      page.waitForNavigation({ waitUntil: 'networkidle', timeout: 15000 }).catch(() => null),
      targetBtn.click()
    ]);

    await page.screenshot({ path: path.join(ssDir, '03_completed.png'), fullPage: true });
    console.log('予約フォームの最終送信が完了しました！');

  } catch (error) {
    console.error('フォーム送信処理エラー:', error);
    await page.screenshot({ path: path.join(ssDir, 'error.png'), fullPage: true }).catch(() => {});
    await notifyDiscord(`❌ **メンズリゼ予約フォーム自動送信エラー**\n\`\`\`\n${error.message}\n\`\`\`\nGitHub ActionsのArtifactsからスクリーンショットを確認してください。`);
    process.exit(1);
  } finally {
    await browser.close();
  }
})();

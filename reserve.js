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
 * 日付フォーマット変換ヘルパー（"2026-12-25" -> 各種表記）
 */
function formatDateVariants(dateStr) {
  const [y, m, d] = dateStr.split('-');
  return {
    iso: `${y}-${m}-${d}`,                     // 2026-12-25
    slash: `${y}/${m}/${d}`,                   // 2026/12/25
    slashNoZero: `${y}/${Number(m)}/${Number(d)}`, // 2026/12/25
    jp: `${Number(m)}月${Number(d)}日`          // 12月25日
  };
}

(async () => {
  const candidates = JSON.parse(process.env.CANDIDATES_JSON || '[]');
  const isDryRun = process.env.DRY_RUN === 'true';
  const formUrl = process.env.RIZE_FORM_URL;

  if (!formUrl) {
    console.error('環境変数 RIZE_FORM_URL が未設定です。');
    process.exit(1);
  }
  if (candidates.length === 0) {
    console.log('候補日時が空のため終了します。');
    process.exit(0);
  }

  // スクリーンショット保存ディレクトリ作成
  const ssDir = path.join(__dirname, 'screenshots');
  if (!fs.existsSync(ssDir)) fs.mkdirSync(ssDir, { recursive: true });

  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    locale: 'ja-JP',
    timezoneId: 'Asia/Tokyo',
    viewport: { width: 1280, height: 1024 }
  });
  const page = await context.newPage();

  try {
    console.log(`フォームへアクセス中: ${formUrl} (DRY_RUN=${isDryRun})`);
    await page.goto(formUrl, { waitUntil: 'networkidle', timeout: 30000 });

    // =========================================================================
    // 【重要】実際のメンズリゼ予約フォームのDOM構造（name属性・ラベル）に合わせて
    // 以下のセレクタを調整してください。
    // =========================================================================

    // 1. 希望院の選択（例: 京都河原町院）
    if (process.env.CLINIC_NAME) {
      // select要素の場合の例（ラベルやname属性に合わせて変更）
      const clinicSelect = page.locator('select[name*="clinic"], select[name*="shop"], select[name*="in"]').first();
      if (await clinicSelect.count() > 0) {
        await clinicSelect.selectOption({ label: new RegExp(process.env.CLINIC_NAME) });
      }
    }

    // 2. 診察券番号・氏名・フリガナ・連絡先
    const fillIfExists = async (selector, value) => {
      if (!value) return;
      const loc = page.locator(selector).first();
      if (await loc.count() > 0) {
        await loc.fill(value);
      }
    };

    await fillIfExists('input[name*="patient"], input[name*="karte"], input[name*="number"]', process.env.PATIENT_ID);
    await fillIfExists('input[name*="name"]:not([name*="kana"])', process.env.USER_NAME);
    await fillIfExists('input[name*="kana"]', process.env.USER_KANA);
    await fillIfExists('input[type="email"], input[name*="mail"]', process.env.USER_EMAIL);
    await fillIfExists('input[type="tel"], input[name*="tel"]', process.env.USER_TEL);

    // 3. 希望部位・施術内容の選択（チェックボックスまたはセレクトボックス）
    if (process.env.TREATMENT_MENU) {
      const menuCheckbox = page.getByLabel(new RegExp(process.env.TREATMENT_MENU)).first();
      if (await menuCheckbox.count() > 0) {
        await menuCheckbox.check();
      }
    }

    // 4. 第1〜第3希望日時の入力
    for (let i = 0; i < Math.min(candidates.length, 3); i++) {
      const rank = i + 1; // 1, 2, 3
      const c = candidates[i];
      const dVar = formatDateVariants(c.date);
      console.log(`第${rank}希望を入力: ${c.date} ${c.startTime}〜${c.endTime}`);

      // ※実際のフォームに合わせて date_1 / time_1 などのセレクタを調整してください
      const dateInput = page.locator(`input[name*="date_${rank}"], input[name*="date${rank}"], select[name*="date_${rank}"]`).first();
      if (await dateInput.count() > 0) {
        const tagName = await dateInput.evaluate(el => el.tagName.toLowerCase());
        if (tagName === 'select') {
          await dateInput.selectOption({ label: new RegExp(dVar.jp) });
        } else {
          await dateInput.fill(dVar.iso);
        }
      }

      const timeSelect = page.locator(`select[name*="time_${rank}"], select[name*="time${rank}"], input[name*="time_${rank}"]`).first();
      if (await timeSelect.count() > 0) {
        const tagName = await timeSelect.evaluate(el => el.tagName.toLowerCase());
        if (tagName === 'select') {
          await timeSelect.selectOption({ label: new RegExp(c.startTime) });
        } else {
          await timeSelect.fill(c.startTime);
        }
      }
    }

    // 入力完了時点のスクリーンショットを保存
    await page.screenshot({ path: path.join(ssDir, '01_filled_form.png'), fullPage: true });

    // 5. 確認画面へ進む
    const confirmBtn = page.locator('button[type="submit"], input[type="submit"], button:has-text("確認")').first();
    if (await confirmBtn.count() > 0) {
      await confirmBtn.click();
      await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
      await page.screenshot({ path: path.join(ssDir, '02_confirm_page.png'), fullPage: true });
    }

    // 6. 最終送信（DRY_RUN時は送信しない）
    if (isDryRun) {
      console.log('DRY_RUNモードのため、最終送信をスキップしました。Artifactsのスクリーンショットを確認してください。');
    } else {
      const submitBtn = page.locator('button[type="submit"]:has-text("送信"), input[type="submit"][value*="送信"], button:has-text("予約する")').first();
      if (await submitBtn.count() > 0) {
        await submitBtn.click();
        await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
        await page.screenshot({ path: path.join(ssDir, '03_completed.png'), fullPage: true });
        console.log('予約フォームの送信が完了しました！');
      } else {
        throw new Error('確認画面の最終送信ボタンが見つかりませんでした。');
      }
    }
  } catch (error) {
    console.error('フォーム送信エラー:', error);
    await page.screenshot({ path: path.join(ssDir, 'error.png'), fullPage: true }).catch(() => {});
    await notifyDiscord(`❌ **メンズリゼPlaywright送信エラー**\n\`\`\`\n${error.message}\n\`\`\`\nGitHub ActionsのArtifactsからスクリーンショットを確認してください。`);
    process.exit(1);
  } finally {
    await browser.close();
  }
})();

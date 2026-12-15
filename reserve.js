const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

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

function formatDateForRize(dateStr) {
  return dateStr.replace(/-/g, '/');
}

(async () => {
  const candidates   = JSON.parse(process.env.CANDIDATES_JSON || '[]');
  const courses      = JSON.parse(process.env.COURSES_JSON || '["ヒゲ脱毛（全部位）","鼻毛"]');
  const calendarName = process.env.CALENDAR_NAME || '未指定';
  const isDryRun     = process.env.DRY_RUN === 'true';
  const formUrl      = process.env.RIZE_FORM_URL || 'https://www.mens-rize.com/members/reserve/#kyoto_kawaramachi';

  const clinicName     = process.env.CLINIC_NAME || '京都河原町院';
  const patientId      = process.env.PATIENT_ID;
  const userName       = process.env.USER_NAME;
  const userKana       = process.env.USER_KANA;
  const userTel        = process.env.USER_TEL;
  const userEmail      = process.env.USER_EMAIL;
  const anesthesiaMode = process.env.ANESTHESIA_MODE || 'none';

  if (!patientId || !userName || !userKana || !userTel || !userEmail) {
    console.error('必須の個人情報Secrets（PATIENT_ID, USER_NAME, USER_KANA, USER_TEL, USER_EMAIL）が不足しています。');
    process.exit(1);
  }

  if (candidates.length === 0) {
    console.log('候補日時が空のため終了します。');
    process.exit(0);
  }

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
    console.log(`アクセス開始 [${calendarName}]: ${formUrl} (DRY_RUN=${isDryRun})`);
    await page.goto(formUrl, { waitUntil: 'networkidle', timeout: 30000 });
    await page.waitForTimeout(500);

    // 1. ご希望の院を選択（ハッシュで未選択だった場合も確実にセレクトボックスから選択）
    const clinicSelect = page.locator(`.iinBox select:has(option[value="${clinicName}"])`).first();
    await clinicSelect.selectOption({ value: clinicName });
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
      const rank = i + 1;
      const c = paddedCandidates[i];
      const formattedDate = formatDateForRize(c.date);
      const timeSlot = mapTimeSlot(c.startTime);

      console.log(`第${rank}希望セット: ${formattedDate} / ${timeSlot}`);

      const dateSelector = `#form${rank}`;
      await page.evaluate(({ sel, val }) => {
        const el = document.querySelector(sel);
        if (el) {
          el.removeAttribute('readonly');
          el.value = val;
          el.dispatchEvent(new Event('change', { bubbles: true }));
        }
      }, { sel: dateSelector, val: formattedDate });

      const timeSelector = `select[name="oclock0${rank}"]`;
      await page.selectOption(timeSelector, { value: timeSlot });
    }

    // 5. ご希望のプラン（courses配列に含まれるすべてのチェックボックスを選択）
    // 例: ["ヒゲ脱毛（全部位）", "鼻毛"] / ["全身"] / ["デリケートゾーン"]
    for (const courseValue of courses) {
      console.log(`プラン選択: ${courseValue}`);
      const checkbox = page.locator(`input[name="course[]"][value="${courseValue}"]`).first();
      if (await checkbox.count() === 0) {
        throw new Error(`指定されたコース選択肢が見つかりません: ${courseValue}`);
      }
      await checkbox.check({ force: true });
      await page.waitForTimeout(200);
    }

    // 6. 麻酔の使用（レーザー脱毛）
    if (anesthesiaMode === 'cream') {
      await page.locator('#anesthesia-cream').check({ force: true });
      await page.waitForTimeout(300);
      await page.locator('#out-of-hospital-application').check({ force: true });
      if (courses.some(c => c.includes('ヒゲ'))) {
        await page.locator('#parts_masui_face').check({ force: true });
      }
      if (courses.includes('デリケートゾーン')) {
        await page.locator('#parts_masui_vio').check({ force: true });
      }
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

    const currentUrl = page.url();
    if (!currentUrl.includes('check.php')) {
      throw new Error('入力確認画面（check.php）へ遷移できませんでした（02_confirm_page.pngを確認してください）。');
    }

    // 8. 最終送信（DRY_RUN時は停止）
    if (isDryRun) {
      console.log('DRY_RUN=true のため、確認画面のスクリーンショット保存で停止しました。');
      return;
    }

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
    console.log(`[${calendarName}] 予約フォームの最終送信が完了しました！`);

  } catch (error) {
    console.error(`[${calendarName}] フォーム送信エラー:`, error);
    await page.screenshot({ path: path.join(ssDir, 'error.png'), fullPage: true }).catch(() => {});
    await notifyDiscord(`❌ **メンズリゼ予約フォーム送信エラー【${calendarName}】**\n\`\`\`\n${error.message}\n\`\`\`\nGitHub ActionsのArtifactsからスクリーンショットを確認してください。`);
    process.exit(1);
  } finally {
    await browser.close();
  }
})();

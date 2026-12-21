<?php
declare(strict_types=1);

/** @var array $_ */
script('iephoto_watermark', 'ipad-uploader');
style('iephoto_watermark', 'ipad-uploader');
$e = static fn ($value): string => htmlspecialchars((string)$value, ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8');
$positions = [
    'top-left' => 'ซ้ายบน', 'top-center' => 'กลางบน', 'top-right' => 'ขวาบน',
    'middle-left' => 'ซ้ายกลาง', 'center' => 'กลาง', 'middle-right' => 'ขวากลาง',
    'bottom-left' => 'ซ้ายล่าง', 'bottom-center' => 'กลางล่าง', 'bottom-right' => 'ขวาล่าง',
];
$crew = ['เดียว', 'ปลื้ม', 'เก้า', 'วีโก้', 'ผา', 'อิงค์', 'เบ้ย', 'เนี๋ยบ', 'เชฟ', 'เอิร์ท'];
?>
<div id="iephoto-pwa"
     data-config-url="<?= $e($_['configUrl'] ?? '') ?>"
     data-upload-url="<?= $e($_['uploadUrl'] ?? '') ?>"
     data-watermark-url="<?= $e($_['watermarkUrl'] ?? '') ?>"
     data-initial-credential="<?= $e($_['initialCredential'] ?? '') ?>">
  <div class="iepu-shell">
    <header class="iepu-topbar">
      <div class="iepu-brand">
        <img src="<?= $e($_['iconUrl'] ?? '') ?>" alt="IE-PHOTO" width="44" height="44">
        <div>
          <div class="iepu-title-row">
            <h1>IE-PHOTO Uploader</h1>
            <span class="iepu-badge">iPad &amp; Web</span>
          </div>
          <p>ใส่ลายน้ำบนเครื่องของคุณ แล้วส่งขึ้นคลังภาพ — เซิร์ฟเวอร์ไม่หน่วง</p>
        </div>
      </div>
      <nav class="iepu-nav" aria-label="ลิงก์ด่วน">
        <span class="iepu-lane" data-lane-badge hidden></span>
        <?php if (!empty($_['galleryUrl'])): ?>
          <a class="iepu-nav-link" href="<?= $e($_['galleryUrl']) ?>">คลังภาพ</a>
        <?php endif; ?>
        <?php if (!empty($_['adminUrl'])): ?>
          <a class="iepu-nav-link" href="<?= $e($_['adminUrl']) ?>">⚙ Admin</a>
        <?php endif; ?>
      </nav>
    </header>

    <aside class="iepu-a2hs" data-a2hs-banner hidden>
      <div class="iepu-a2hs-text">
        <strong>📱 ใช้บน iPad แบบแอปเต็มจอ:</strong>
        <span>แตะปุ่มแชร์ <kbd>⍐</kbd> บนแถบ Safari แล้วเลือก <strong>“เพิ่มไปยังหน้าจอโฮม” (Add to Home Screen)</strong></span>
      </div>
      <button type="button" class="iepu-ghost-btn" data-a2hs-dismiss aria-label="ซ่อนคำแนะนำ">รับทราบ</button>
    </aside>

    <main class="iepu-grid">
      <!-- Left column: Step 1 (Connect) + Step 2 (Watermark) -->
      <div class="iepu-sidebar">
        <section class="iepu-card" aria-labelledby="iepu-step1">
          <div class="iepu-card-head">
            <span class="iepu-step">1</span>
            <h2 id="iepu-step1">เชื่อมต่องาน</h2>
          </div>

          <div class="iepu-conn is-busy" data-conn-status role="status" aria-live="polite">กำลังตรวจสอบโฟลเดอร์ที่แอดมินเปิดรับ…</div>
          <button type="button" class="iepu-btn iepu-btn-outline" data-connect-btn>↻ รีเฟรชโฟลเดอร์จากแอดมิน</button>

          <label class="iepu-label" for="iepu-uploader">ชื่อช่างภาพ (ชื่อโฟลเดอร์ที่จะเก็บรูป)</label>
          <input id="iepu-uploader"
                 type="text"
                 class="iepu-input"
                 maxlength="80"
                 autocomplete="name"
                 placeholder="เช่น สมชาย หรือแตะเลือกชื่อด้านล่าง"
                 data-uploader-input>
          <div class="iepu-chips" aria-label="เลือกชื่อด่วน">
            <?php foreach ($crew as $person): ?>
              <button type="button" class="iepu-chip" data-name-chip="<?= $e($person) ?>"><?= $e($person) ?></button>
            <?php endforeach; ?>
          </div>

          <details class="iepu-advanced" data-advanced-box<?= !empty($_['initialCredential']) ? ' open' : '' ?>>
            <summary>ใช้ลิงก์แชร์ (/s/) หรือรหัสงานอื่น (ไม่บังคับ)</summary>
            <label class="iepu-label" for="iepu-code">เว้นว่าง = ใช้โฟลเดอร์ที่แอดมินเปิดรับอัตโนมัติ</label>
            <div class="iepu-input-row">
              <input id="iepu-code"
                     type="text"
                     class="iepu-input"
                     autocomplete="off"
                     autocapitalize="off"
                     autocorrect="off"
                     spellcheck="false"
                     placeholder="วางลิงก์ /s/... หรือรหัสงานเฉพาะกิจ"
                     value="<?= $e($_['initialCredential'] ?? '') ?>"
                     data-code-input>
              <button type="button" class="iepu-btn iepu-btn-soft" data-paste-btn title="วางจากคลิปบอร์ด">วาง</button>
            </div>
          </details>
        </section>

        <section class="iepu-card" aria-labelledby="iepu-step2">
          <div class="iepu-card-head">
            <span class="iepu-step">2</span>
            <h2 id="iepu-step2">ตั้งค่าลายน้ำ</h2>
          </div>

          <label class="iepu-label" for="iepu-sport">สีลายน้ำ / ปลายทาง</label>
          <select id="iepu-sport" class="iepu-select" data-sport-select disabled>
            <option value="">— เชื่อมต่อก่อนเพื่อโหลดรายการ —</option>
          </select>
          <p class="iepu-hint" data-colour-hint>สีลายน้ำตามสนามจะแสดงหลังเชื่อมต่อ</p>

          <div class="iepu-wm-row">
            <div>
              <span class="iepu-label" id="iepu-pos-title">ตำแหน่งลายน้ำ</span>
              <div class="iepu-pos-grid" role="radiogroup" aria-labelledby="iepu-pos-title">
                <?php foreach ($positions as $key => $label): ?>
                  <button type="button"
                          class="iepu-pos-cell<?= $key === 'top-left' ? ' is-active' : '' ?>"
                          role="radio"
                          aria-checked="<?= $key === 'top-left' ? 'true' : 'false' ?>"
                          aria-label="<?= $e($label) ?>"
                          title="<?= $e($label) ?>"
                          data-pos-cell="<?= $e($key) ?>">
                    <span></span>
                  </button>
                <?php endforeach; ?>
              </div>
              <div class="iepu-pos-caption">ตำแหน่ง: <strong data-pos-label>ซ้ายบน</strong></div>
            </div>

            <div class="iepu-opacity-box">
              <div class="iepu-opacity-head">
                <label class="iepu-label" for="iepu-opacity">ความเข้ม</label>
                <strong data-opacity-label>100%</strong>
              </div>
              <input id="iepu-opacity"
                     type="range"
                     class="iepu-slider"
                     min="10"
                     max="100"
                     step="5"
                     value="100"
                     data-opacity-input>
              <p class="iepu-hint">ลากปรับความเข้มแล้วดูผลจากตัวอย่างรูปจริงได้ทันที</p>
            </div>
          </div>
        </section>
      </div>

      <!-- Right column: Step 3 (Select Photos, Preview, Watermark + Upload Queue) -->
      <section class="iepu-card iepu-workspace" aria-labelledby="iepu-step3">
        <div class="iepu-card-head">
          <span class="iepu-step">3</span>
          <h2 id="iepu-step3">รูปของคุณ</h2>
          <div class="iepu-head-actions" data-file-actions hidden>
            <button type="button" class="iepu-ghost-btn" data-add-files>＋ เพิ่มรูป</button>
            <button type="button" class="iepu-ghost-btn is-danger" data-clear-files>ล้างรายการ</button>
          </div>
        </div>

        <div class="iepu-dropzone" data-dropzone>
          <input type="file" accept="image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp" multiple hidden data-pick-photos>
          <input type="file" webkitdirectory directory multiple hidden data-pick-folder>

          <div class="iepu-drop-info">
            <strong data-drop-title>เลือกรูปจาก iPad หรือลากไฟล์มาวาง</strong>
            <span data-drop-subtitle>รองรับทั้งแอปรูปภาพ (Photos), แอปไฟล์ (Files) และตัวอ่าน SD Card · ไฟล์ต้นฉบับในเครื่องไม่ถูกแก้ไข</span>
          </div>

          <div class="iepu-pick-buttons">
            <button type="button" class="iepu-btn iepu-btn-pick" data-trigger-photos>
              📷 เลือกรูปภาพ / ไฟล์รูป
            </button>
            <button type="button" class="iepu-btn iepu-btn-pick iepu-btn-folder" data-trigger-folder>
              📁 เลือกทั้งโฟลเดอร์ (SD Card / แอปไฟล์)
            </button>
          </div>
        </div>

        <div class="iepu-stage">
          <div class="iepu-stage-bar" data-preview-bar hidden>
            <button type="button" class="iepu-nav-photo" data-prev-photo aria-label="รูปก่อนหน้า">◀</button>
            <span data-preview-caption>ตัวอย่างรูปที่ 1</span>
            <button type="button" class="iepu-nav-photo" data-next-photo aria-label="รูปถัดไป">▶</button>
          </div>
          <div class="iepu-canvas-box">
            <canvas data-preview-canvas hidden></canvas>
            <p class="iepu-empty-preview" data-preview-empty>
              ตัวอย่างลายน้ำจะแสดงที่นี่<br>
              <span>หลังเชื่อมต่องานและเลือกรูปแล้ว</span>
            </p>
          </div>
        </div>

        <div class="iepu-action-bar">
          <button type="button" class="iepu-btn iepu-btn-primary" data-start-btn disabled>
            เริ่มใส่ลายน้ำ + อัปโหลด
          </button>
          <button type="button" class="iepu-btn iepu-btn-stop" data-stop-btn disabled>
            หยุด
          </button>
        </div>

        <div class="iepu-progress-wrap">
          <div class="iepu-progress-track">
            <div class="iepu-progress-fill" data-progress-fill></div>
          </div>
          <div class="iepu-status-row">
            <span class="iepu-status-text" data-status-text>พร้อมเมื่อเชื่อมต่องานและเลือกรูปแล้ว</span>
            <strong class="iepu-percent" data-percent-text>0%</strong>
          </div>
          <div class="iepu-wakelock" data-wakelock-hint hidden>
            ☀ เปิดหน้าจอค้างไว้อัตโนมัติระหว่างส่งรูป — กรุณาอย่าพับจอหรือสลับแอปนานเกินไป
          </div>
        </div>

        <div class="iepu-failed-wrap" data-failed-wrap hidden>
          <div class="iepu-failed-head">
            <span>ส่งไม่สำเร็จ (<strong data-failed-count>0</strong> รูป)</span>
            <button type="button" class="iepu-btn iepu-btn-soft" data-retry-failed>ลองส่งรูปที่ไม่สำเร็จอีกครั้ง</button>
          </div>
          <ul class="iepu-failed-list" data-failed-list></ul>
        </div>
      </section>
    </main>
  </div>
</div>

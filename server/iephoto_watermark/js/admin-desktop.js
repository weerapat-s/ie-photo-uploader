(function () {
  'use strict';
  const root = document.getElementById('iephoto-admin');
  const section = root && root.querySelector('[data-desktop-section]');
  if (!section) return;
  const url = root.dataset.desktopCodesUrl;
  const csrf = document.querySelector('head')?.dataset.requesttoken || window.OC?.requestToken || '';
  const $ = (s) => section.querySelector(s);
  const status = $('[data-dc-status]');
  const list = $('[data-dc-list]');
  const albumSel = $('[data-dc-album]');
  const ipadBaseUrl = section.dataset.ipadUploaderUrl || '';
  const ipadCopyBtn = $('[data-ipad-link-copy]');
  const ipadLinkInput = $('[data-ipad-link-input]');

  if (ipadCopyBtn && ipadLinkInput) {
    ipadCopyBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(ipadLinkInput.value);
        ipadCopyBtn.textContent = 'คัดลอกแล้ว';
        setTimeout(() => { ipadCopyBtn.textContent = 'คัดลอก'; }, 1600);
      } catch (_) {
        ipadLinkInput.select();
      }
    });
  }

  async function api(path, opts = {}) {
    opts.headers = Object.assign({ requesttoken: csrf, Accept: 'application/json' }, opts.headers || {});
    opts.credentials = 'same-origin';
    const res = await fetch(path, opts);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'เกิดข้อผิดพลาด');
    return data;
  }

  function render(codes) {
    list.replaceChildren();
    if (!codes.length) { list.innerHTML = '<p class="iep-help">ยังไม่มีรหัส</p>'; return; }
    const now = Date.now() / 1000;
    codes.forEach((c) => {
      const row = document.createElement('div');
      row.className = 'iep-link';
      const state = c.revoked ? 'ยกเลิกแล้ว' : (c.expiresAt < now ? 'หมดอายุ' : 'ใช้ได้ถึง ' + new Date(c.expiresAt * 1000).toLocaleDateString('th-TH'));
      const text = document.createElement('span');
      text.textContent = c.label + (c.album ? ' · ' + c.album : '') + ' · ' + state;
      row.appendChild(text);
      if (!c.revoked && c.expiresAt > now) {
        const btn = document.createElement('button');
        btn.type = 'button'; btn.className = 'iep-secondary'; btn.textContent = 'ยกเลิกรหัส';
        btn.addEventListener('click', async () => {
          if (!confirm('ยกเลิกรหัส "' + c.label + '"? โปรแกรมที่ใช้รหัสนี้จะส่งรูปไม่ได้ทันที')) return;
          try {
            await api(url + '/' + encodeURIComponent(c.id) + '/revoke', { method: 'POST' });
          } catch (e) { status.textContent = e.message; return; }
          load();
        });
        row.appendChild(btn);
      }
      list.appendChild(row);
    });
  }

  async function load() {
    try {
      const data = await api(url);
      const current = albumSel.value;
      albumSel.querySelectorAll('option:not([value=""])').forEach((o) => o.remove());
      data.albums.forEach((a) => { const o = document.createElement('option'); o.value = a.name; o.textContent = a.name; albumSel.appendChild(o); });
      albumSel.value = current;
      render(data.codes);
    } catch (e) { list.textContent = e.message; }
  }

  $('[data-dc-create]').addEventListener('click', async () => {
    status.textContent = 'กำลังสร้าง…';
    const body = new URLSearchParams({ label: $('[data-dc-label]').value, album: albumSel.value, days: $('[data-dc-days]').value });
    try {
      const made = await api(url, { method: 'POST', body });
      status.textContent = 'รหัส: ' + made.code + '  (แสดงครั้งเดียว คัดลอกเก็บไว้)';
      if (ipadBaseUrl && made.code) {
        const sep = ipadBaseUrl.includes('?') ? '&' : '?';
        const directUrl = ipadBaseUrl + sep + 'code=' + encodeURIComponent(made.code);
        const copyDirect = document.createElement('button');
        copyDirect.type = 'button';
        copyDirect.className = 'iep-secondary';
        copyDirect.style.marginLeft = '10px';
        copyDirect.textContent = 'คัดลอกลิงก์พร้อมรหัส (สำหรับ iPad)';
        copyDirect.addEventListener('click', async () => {
          try {
            await navigator.clipboard.writeText(directUrl);
            copyDirect.textContent = 'คัดลอกลิงก์ iPad แล้ว';
          } catch (_) {
            window.prompt('คัดลอกลิงก์สำหรับ iPad:', directUrl);
          }
        });
        status.appendChild(copyDirect);
      }
      $('[data-dc-label]').value = '';
      load();
    } catch (e) { status.textContent = e.message; }
  });

  load();

  // --- Centralized Live Active Target (Admin picks one folder for all desktop & iPad clients) ---
  const atSection = root.querySelector('[data-active-target-section]');
  const atUrl = root.dataset.activeTargetUrl || '';
  const foldersUrl = root.dataset.foldersUrl || '';
  if (!atSection || !atUrl) return;

  const $at = (s) => atSection.querySelector(s);
  const atState = $at('[data-at-state]');
  const atOwner = $at('[data-at-owner]');
  const atFolder = $at('[data-at-folder]');
  const atToggle = $at('[data-at-toggle]');
  const atSelected = $at('[data-at-selected]');
  const atPopover = $at('[data-at-popover]');
  const atSearch = $at('[data-at-search]');
  const atOptions = $at('[data-at-options]');
  const atEmpty = $at('[data-at-empty]');
  const atNewFolder = $at('[data-at-new-folder]');
  const atEnable = $at('[data-at-enable]');
  const atDisable = $at('[data-at-disable]');
  const atStatus = $at('[data-at-status]');

  let atPaths = ['/'];

  function atFolderLabel(p) {
    return p === '/' ? 'หน้าหลัก (/)' : p;
  }

  function closeAtPicker() {
    atPopover.hidden = true;
    atToggle.setAttribute('aria-expanded', 'false');
  }

  function renderAtOptions(filterText) {
    const q = String(filterText || '').trim().toLowerCase();
    const list = q ? atPaths.filter((p) => atFolderLabel(p).toLowerCase().includes(q)) : atPaths;
    atOptions.replaceChildren();
    atEmpty.hidden = list.length > 0;
    list.forEach((p) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'iep-folder-option';
      btn.setAttribute('role', 'option');
      btn.setAttribute('aria-selected', p === atFolder.value ? 'true' : 'false');
      const icon = document.createElement('span');
      icon.className = 'iep-folder-option-icon';
      icon.textContent = '📁';
      const label = document.createElement('span');
      label.textContent = atFolderLabel(p);
      btn.append(icon, label);
      btn.addEventListener('click', () => {
        atFolder.value = p;
        atSelected.textContent = atFolderLabel(p);
        closeAtPicker();
      });
      atOptions.appendChild(btn);
    });
  }

  async function loadAtFolders(uid, preferredPath) {
    if (!uid || !foldersUrl) return;
    atToggle.disabled = true;
    atSelected.textContent = 'กำลังโหลดโฟลเดอร์…';
    try {
      const sep = foldersUrl.includes('?') ? '&' : '?';
      const data = await api(foldersUrl + sep + 'uid=' + encodeURIComponent(uid));
      atPaths = Array.isArray(data.folders) && data.folders.length ? data.folders : ['/'];
      const chosen = preferredPath && atPaths.includes(preferredPath) ? preferredPath : atPaths[0];
      atFolder.value = chosen;
      atSelected.textContent = atFolderLabel(chosen);
      renderAtOptions(atSearch.value);
    } catch (e) {
      atStatus.textContent = e.message;
      atSelected.textContent = 'โหลดรายการโฟลเดอร์ไม่สำเร็จ';
    } finally {
      atToggle.disabled = false;
    }
  }

  function renderAtState(data) {
    if (data.enabled) {
      atState.textContent = `🟢 กำลังเปิดรับอัปโหลด: ${data.uid}:${data.path}`;
      atState.style.color = '#1f6b4a';
    } else {
      atState.textContent = '🔴 ปิดรับอัปโหลดอยู่ (ทุกเครื่องไม่สามารถส่งรูปได้)';
      atState.style.color = '#c93a62';
    }
  }

  async function loadAtConfig() {
    try {
      const data = await api(atUrl);
      atOwner.replaceChildren();
      (data.users || []).forEach((u) => {
        const opt = document.createElement('option');
        opt.value = u.uid;
        opt.textContent = u.name === u.uid ? u.uid : `${u.name} (${u.uid})`;
        atOwner.appendChild(opt);
      });
      if (data.uid) atOwner.value = data.uid;
      renderAtState(data);
      if (atOwner.value) {
        await loadAtFolders(atOwner.value, data.path || '/');
      }
    } catch (e) {
      atState.textContent = e.message;
    }
  }

  async function saveAt(enabled) {
    atEnable.disabled = true;
    atDisable.disabled = true;
    atStatus.textContent = enabled ? 'กำลังเปิดรับอัปโหลด…' : 'กำลังปิดรับอัปโหลด…';
    try {
      const body = new URLSearchParams({
        uid: atOwner.value,
        path: atFolder.value || '/',
        enabled: enabled ? '1' : '0',
      });
      const data = await api(atUrl, { method: 'POST', body });
      renderAtState(data);
      atStatus.textContent = data.enabled
        ? `เปิดรับอัปโหลดแล้ว — ทุกเครื่องจะส่งรูปเข้า "${data.path}" ทันที`
        : 'ปิดรับอัปโหลดเรียบร้อยแล้ว — ทุกเครื่องไม่สามารถส่งรูปได้จนกว่าจะเปิดใหม่';
    } catch (e) {
      atStatus.textContent = e.message;
    } finally {
      atEnable.disabled = false;
      atDisable.disabled = false;
    }
  }

  atOwner.addEventListener('change', () => loadAtFolders(atOwner.value, '/'));
  atToggle.addEventListener('click', () => {
    const open = atPopover.hidden;
    atPopover.hidden = !open;
    atToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) {
      renderAtOptions(atSearch.value);
      atSearch.focus();
    }
  });
  atSearch.addEventListener('input', () => renderAtOptions(atSearch.value));
  document.addEventListener('click', (ev) => {
    if (!atSection.contains(ev.target)) closeAtPicker();
  });

  if (atNewFolder) {
    atNewFolder.addEventListener('click', async () => {
      const base = atFolder.value === '/' ? '' : atFolder.value;
      const name = window.prompt(`สร้างโฟลเดอร์ใหม่ภายใต้ "${atFolderLabel(atFolder.value)}":`);
      if (!name || !name.trim()) return;
      const nextPath = (base ? base + '/' : '/') + name.trim().replace(/^\/+/, '');
      try {
        const body = new URLSearchParams({ uid: atOwner.value, path: nextPath });
        const data = await api(foldersUrl, { method: 'POST', body });
        atPaths = Array.isArray(data.folders) ? data.folders : atPaths;
        atFolder.value = nextPath;
        atSelected.textContent = atFolderLabel(nextPath);
        renderAtOptions('');
        atStatus.textContent = `สร้างโฟลเดอร์ ${nextPath} แล้ว (กด "เปิดรับอัปโหลดโฟลเดอร์นี้" เพื่อเริ่มรับรูป)`;
      } catch (e) {
        atStatus.textContent = e.message;
      }
    });
  }

  atEnable.addEventListener('click', () => saveAt(true));
  atDisable.addEventListener('click', () => saveAt(false));
  loadAtConfig();
})();

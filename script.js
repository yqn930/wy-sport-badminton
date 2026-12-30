// ==================== 常數與角色設定 ====================
const STORAGE_KEY = 'wy_sport_badminton_manager_v1';
const OWNER_UID = '9RUTGOr41FS2wefmm68ch9Y8N9H3'; // Firebase Authentication 中老闆帳號的 UID

let classes = [];
let students = [];
let attendanceRecords = {}; // { [classId]: { [dateStr]: { [studentId]: 'present' | 'leave' | 'absent' } } }
let activeClassId = '';
let activeAttendanceDate = '';
let workspaceTab = 'attendance'; // 'attendance' | 'roster'
let attendanceMode = 'single'; // 'single' | 'matrix'
let autoSyncLeave = true;
let modalSelectedLeaveDates = new Set();

// 帳號與角色狀態
let currentUser = null;
let isOwner = false;
let coachProfiles = {}; // { [uid]: { email, name, displayName, hasData } }

// Firebase Realtime Database 同步狀態
let rtdb = null;
let cloudRef = null;
let isSyncingFromCloud = false;
let cloudPushTimer = null;
let authListenerBound = false;
let previousOwnerByClassId = {}; // { [classId]: ownerUid } 用於老闆重新指派班級時清理舊教練節點

const now = new Date();
let calendarYear = now.getFullYear();
let calendarMonth = now.getMonth(); // 0-11

// ==================== 工具函式 ====================
function uid(prefix = 'id') {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

function formatDateStr(y, m, d) {
  return `${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function getWeekdayLabel(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  return ['日', '一', '二', '三', '四', '五', '六'][dt.getDay()];
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function getAttendanceKey() {
  const cls = getActiveClass();
  return cls ? cls.id : '__general__';
}

function getStudentAgeValue(stu) {
  if (!stu || stu.age === '' || stu.age === null || stu.age === undefined) return null;
  const n = Number(stu.age);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function getCoachLabelByUid(coachUid) {
  if (!coachUid) return '未指定教練';
  if (coachUid === OWNER_UID) {
    const ownerProf = coachProfiles[OWNER_UID];
    return ownerProf?.displayName || ownerProf?.name || '老闆';
  }
  const prof = coachProfiles[coachUid];
  if (prof && prof.displayName) return prof.displayName;
  if (prof && prof.name) return prof.name;
  if (prof && prof.email) return prof.email.split('@')[0];
  return `教練 (${coachUid.slice(0, 6)})`;
}

async function renameMyProfile() {
  if (!rtdb || !currentUser) return;
  const uidNow = currentUser.uid;
  const currentLabel = getCoachLabelByUid(uidNow);
  const nextName = window.prompt('請輸入你的顯示名稱：', currentLabel);
  if (nextName === null) return;

  const trimmed = nextName.trim();
  if (!trimmed) {
    showToast('名稱不能為空白', 'error');
    return;
  }

  try {
    await rtdb.ref(`wy_sport_workspaces/coaches/${uidNow}/profile`).update({
      email: currentUser.email || '',
      displayName: trimmed,
      name: trimmed,
      updatedAt: new Date().toISOString()
    });

    coachProfiles[uidNow] = {
      ...(coachProfiles[uidNow] || {}),
      email: currentUser.email || '',
      name: trimmed,
      displayName: trimmed,
      hasData: true
    };

    if (!isOwner) {
      classes = classes.map(c => ({ ...c, coachName: trimmed }));
      saveData();
    }

    updateHeaderSubtitle();
    renderClassList();
    renderRoster();
    showToast(`已將名稱更新為「${trimmed}」`);
  } catch (err) {
    console.error('更新名稱失敗：', err);
    showToast(`更新失敗：${err.code || err.message || '權限不足'}`, 'error');
  }
}

function showToast(message, type = 'success') {
  const container = document.getElementById('toastContainer');
  if (!container) return;
  const el = document.createElement('div');
  const tone = type === 'error'
    ? 'bg-rose-600 text-white'
    : type === 'info'
      ? 'bg-slate-900 text-champagne-200 border border-champagne-300/30'
      : 'bg-court-700 text-white';
  el.className = `toast-anim px-4 py-2.5 rounded-xl shadow-lg text-xs sm:text-sm font-bold flex items-center gap-2 ${tone}`;
  el.innerHTML = `<i class="fa-solid ${type === 'error' ? 'fa-circle-exclamation' : 'fa-circle-check'}"></i><span>${escapeHtml(message)}</span>`;
  container.appendChild(el);
  setTimeout(() => el.remove(), 2400);
}

function openConfirmModal(title, message, actions) {
  document.getElementById('confirmModalTitle').textContent = title;
  document.getElementById('confirmModalMessage').textContent = message;
  const box = document.getElementById('confirmModalActions');
  box.innerHTML = '';
  actions.forEach(act => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = act.label;
    btn.className = act.className;
    btn.onclick = async () => {
      closeConfirmModal();
      if (act.onClick) await act.onClick();
    };
    box.appendChild(btn);
  });
  document.getElementById('confirmModal').classList.remove('hidden');
}

function closeConfirmModal() {
  document.getElementById('confirmModal').classList.add('hidden');
}

// ==================== 儲存與本機備援 ====================
function getStateSnapshot() {
  return {
    classes,
    students,
    attendanceRecords,
    activeClassId,
    autoSyncLeave
  };
}

function applyStateSnapshot(parsed, options = {}) {
  if (!parsed || typeof parsed !== 'object') return;
  const preserveDate = options.preserveDate !== false;
  const prevDate = activeAttendanceDate;

  classes = Array.isArray(parsed.classes) ? parsed.classes : [];
  students = Array.isArray(parsed.students) ? parsed.students : [];
  attendanceRecords = parsed.attendanceRecords && typeof parsed.attendanceRecords === 'object'
    ? parsed.attendanceRecords
    : {};
  autoSyncLeave = parsed.autoSyncLeave !== false;
  activeClassId = classes.some(c => c.id === parsed.activeClassId)
    ? parsed.activeClassId
    : (classes[0]?.id || '');

  const activeCls = getActiveClass();
  const dates = (activeCls && activeCls.dates) || [];
  if (preserveDate && prevDate && dates.includes(prevDate)) {
    activeAttendanceDate = prevDate;
  } else {
    activeAttendanceDate = dates[0] || '';
  }
}

function saveData() {
  const snapshot = getStateSnapshot();
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(snapshot));
  } catch (err) {
    console.error('本機儲存失敗：', err);
  }
  scheduleCloudPush(snapshot);
}

// ==================== 登入與登出控制 ====================
function setAuthGateVisible(visible, errorText = '') {
  const gate = document.getElementById('authGate');
  const errEl = document.getElementById('loginErrorMsg');
  if (gate) gate.classList.toggle('hidden', !visible);
  if (errEl) {
    errEl.textContent = errorText;
    errEl.classList.toggle('hidden', !errorText);
  }
}

async function handleLoginSubmit(e) {
  e.preventDefault();
  const email = (document.getElementById('loginEmailInput')?.value || '').trim();
  const password = document.getElementById('loginPasswordInput')?.value || '';
  const btn = document.getElementById('loginSubmitBtn');

  setAuthGateVisible(true, '');
  if (btn) {
    btn.disabled = true;
    btn.textContent = '驗證中...';
  }

  try {
    await firebase.auth().signInWithEmailAndPassword(email, password);
    const pwdInput = document.getElementById('loginPasswordInput');
    if (pwdInput) pwdInput.value = '';
  } catch (err) {
    let msg = '登入失敗，請確認帳號與密碼是否正確。';
    if (
      err.code === 'auth/invalid-credential' ||
      err.code === 'auth/wrong-password' ||
      err.code === 'auth/user-not-found'
    ) {
      msg = '電子郵件或密碼錯誤。';
    } else if (err.code === 'auth/too-many-requests') {
      msg = '嘗試次數過多，請稍後再試。';
    }
    setAuthGateVisible(true, msg);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = '登入系統';
    }
  }
}

async function handleLogout() {
  if (!window.firebase) return;
  clearTimeout(cloudPushTimer);
  if (cloudRef) {
    cloudRef.off();
    cloudRef = null;
  }
  await firebase.auth().signOut();
  currentUser = null;
  isOwner = false;
  coachProfiles = {};
  previousOwnerByClassId = {};
  classes = [];
  students = [];
  attendanceRecords = {};
  activeClassId = '';
  activeAttendanceDate = '';
  localStorage.removeItem(STORAGE_KEY);
  refreshCurrentView();
  setAuthGateVisible(true, '');
  showToast('已登出系統', 'info');
}

// ==================== Firebase Realtime Database 同步 ====================
function scheduleCloudPush(snapshot) {
  if (!rtdb || !currentUser || isSyncingFromCloud) return;
  clearTimeout(cloudPushTimer);
  cloudPushTimer = setTimeout(() => {
    pushCloudData(snapshot);
  }, 250);
}

async function pushCloudData(snapshot = getStateSnapshot()) {
  if (!rtdb || !currentUser || isSyncingFromCloud) return;
  try {
    const uidNow = currentUser.uid;
    const emailPrefix = (currentUser.email || '').split('@')[0] || uidNow.slice(0, 6);

    if (!isOwner) {
      const existingProfile = coachProfiles[uidNow] || {};
      const resolvedName = existingProfile.displayName || existingProfile.name || emailPrefix;

      const ownedClasses = (snapshot.classes || []).map(c => ({
        ...c,
        ownerUid: uidNow,
        coachName: resolvedName
      }));
      const ownedStudents = (snapshot.students || []).map(s => ({
        ...s,
        ownerUid: uidNow
      }));

      await rtdb.ref(`wy_sport_workspaces/coaches/${uidNow}`).set({
        profile: {
          email: currentUser.email || existingProfile.email || '',
          name: resolvedName,
          displayName: resolvedName,
          updatedAt: new Date().toISOString()
        },
        classes: ownedClasses,
        students: ownedStudents,
        attendanceRecords: snapshot.attendanceRecords || {},
        activeClassId: snapshot.activeClassId || '',
        autoSyncLeave: snapshot.autoSyncLeave !== false,
        updatedAt: new Date().toISOString()
      });
    } else {
      const targetUids = new Set([
        uidNow,
        ...Object.keys(coachProfiles),
        ...Object.values(previousOwnerByClassId).filter(Boolean),
        ...(snapshot.classes || []).map(c => c.ownerUid).filter(Boolean),
        ...(snapshot.students || []).map(s => s.ownerUid).filter(Boolean)
      ]);

      for (const targetUid of targetUids) {
        const clsList = (snapshot.classes || [])
          .filter(c => c.ownerUid === targetUid)
          .map(c => ({ ...c, coachName: getCoachLabelByUid(targetUid) }));
        const clsIds = new Set(clsList.map(c => c.id));
        const stuList = (snapshot.students || []).filter(s => s.ownerUid === targetUid || clsIds.has(s.classId));

        const attMap = {};
        clsList.forEach(c => {
          if (snapshot.attendanceRecords && snapshot.attendanceRecords[c.id]) {
            attMap[c.id] = snapshot.attendanceRecords[c.id];
          }
        });

        await rtdb.ref(`wy_sport_workspaces/coaches/${targetUid}`).update({
          classes: clsList,
          students: stuList,
          attendanceRecords: attMap,
          autoSyncLeave: snapshot.autoSyncLeave !== false,
          updatedAt: new Date().toISOString()
        });
      }

      const nextMap = {};
      (snapshot.classes || []).forEach(c => {
        if (c.ownerUid) nextMap[c.id] = c.ownerUid;
      });
      previousOwnerByClassId = nextMap;
    }
  } catch (err) {
    console.error('雲端同步失敗：', err);
    showToast(`雲端寫入失敗：${err.code || err.message || '權限不足'}`, 'error');
  }
}

function refreshCurrentView() {
  updateHeaderSubtitle();
  const isSetupVisible = !document.getElementById('viewSetup').classList.contains('hidden');
  if (isSetupVisible) {
    renderClassList();
    renderCalendar();
  } else {
    document.getElementById('autoSyncLeaveCheckbox').checked = autoSyncLeave;
    renderKPIs();
    if (workspaceTab === 'attendance') {
      renderAttendance();
    } else {
      renderRoster();
    }
  }
}

async function startCloudSync() {
  rtdb = firebase.database();
  if (cloudRef) cloudRef.off();

  currentUser = firebase.auth().currentUser;
  if (!currentUser) return;
  isOwner = Boolean(OWNER_UID) && currentUser.uid === OWNER_UID;

  if (isOwner) {
    cloudRef = rtdb.ref('wy_sport_workspaces/coaches');
  } else {
    cloudRef = rtdb.ref(`wy_sport_workspaces/coaches/${currentUser.uid}`);
  }

  cloudRef.on('value', (liveSnap) => {
    const val = liveSnap.val() || {};
    isSyncingFromCloud = true;

    if (isOwner) {
      const mergedClasses = [];
      const mergedStudents = [];
      const mergedAtt = {};
      coachProfiles = {};
      previousOwnerByClassId = {};

      Object.keys(val).forEach(coachUid => {
        const node = val[coachUid] || {};
        const prof = node.profile || {};
        const coachLabel = prof.displayName || prof.name || (prof.email ? prof.email.split('@')[0] : (coachUid === OWNER_UID ? '老闆' : coachUid.slice(0, 6)));
        coachProfiles[coachUid] = {
          email: prof.email || '',
          name: prof.name || '',
          displayName: prof.displayName || '',
          hasData: Boolean(
            prof.email ||
            prof.displayName ||
            prof.name ||
            (Array.isArray(node.classes) && node.classes.length) ||
            (Array.isArray(node.students) && node.students.length)
          )
        };

        (Array.isArray(node.classes) ? node.classes : []).forEach(c => {
          mergedClasses.push({
            ...c,
            ownerUid: coachUid,
            coachName: coachLabel
          });
          previousOwnerByClassId[c.id] = coachUid;
        });
        (Array.isArray(node.students) ? node.students : []).forEach(s => {
          mergedStudents.push({
            ...s,
            ownerUid: s.ownerUid || coachUid
          });
        });
        if (node.attendanceRecords && typeof node.attendanceRecords === 'object') {
          Object.assign(mergedAtt, node.attendanceRecords);
        }
      });

      applyStateSnapshot({
        classes: mergedClasses,
        students: mergedStudents,
        attendanceRecords: mergedAtt,
        activeClassId: activeClassId || (mergedClasses[0]?.id || ''),
        autoSyncLeave
      }, { preserveDate: true });
    } else {
      const prof = val.profile || {};
      const coachLabel = prof.displayName || prof.name || (currentUser.email || '').split('@')[0] || currentUser.uid.slice(0, 6);
      coachProfiles = {
        [currentUser.uid]: {
          email: currentUser.email || prof.email || '',
          name: prof.name || coachLabel,
          displayName: prof.displayName || coachLabel,
          hasData: true
        }
      };
      applyStateSnapshot({
        classes: (Array.isArray(val.classes) ? val.classes : []).map(c => ({
          ...c,
          ownerUid: currentUser.uid,
          coachName: coachLabel
        })),
        students: (Array.isArray(val.students) ? val.students : []).map(s => ({
          ...s,
          ownerUid: currentUser.uid
        })),
        attendanceRecords: val.attendanceRecords && typeof val.attendanceRecords === 'object'
          ? val.attendanceRecords
          : {},
        activeClassId: val.activeClassId || '',
        autoSyncLeave: val.autoSyncLeave !== false
      }, { preserveDate: true });
    }

    localStorage.setItem(STORAGE_KEY, JSON.stringify(getStateSnapshot()));
    isSyncingFromCloud = false;
    refreshCurrentView();
  });
}

async function initCloudDb() {
  const cfg = window.WY_FIREBASE_CONFIG;
  if (!window.firebase || !cfg || !cfg.databaseURL) {
    console.warn('缺少 firebase-config.js 或 databaseURL');
    setAuthGateVisible(true, '缺少 Firebase 設定檔，無法進行登入驗證。');
    return;
  }

  if (!firebase.apps.length) {
    firebase.initializeApp(cfg);
  }

  try {
    await firebase.auth().setPersistence(firebase.auth.Auth.Persistence.LOCAL);
  } catch (err) {
    console.warn('設定 Auth Persistence 失敗：', err);
  }

  if (authListenerBound) return;
  authListenerBound = true;

  firebase.auth().onAuthStateChanged(async (user) => {
    if (!user) {
      if (cloudRef) {
        cloudRef.off();
        cloudRef = null;
      }
      currentUser = null;
      isOwner = false;
      coachProfiles = {};
      classes = [];
      students = [];
      attendanceRecords = {};
      activeClassId = '';
      activeAttendanceDate = '';
      refreshCurrentView();
      setAuthGateVisible(true, '');
      return;
    }

    try {
      setAuthGateVisible(false, '');
      await startCloudSync();
    } catch (err) {
      console.error('雲端連線失敗：', err);
      showToast(`雲端連線失敗：${err.code || err.message || '權限不足'}`, 'error');
    }
  });
}

function getActiveClass() {
  return classes.find(c => c.id === activeClassId) || null;
}

function updateHeaderSubtitle() {
  const cls = getActiveClass();
  const el = document.getElementById('headerClassSubtitle');
  if (!el) return;

  const rolePrefix = currentUser
    ? (isOwner ? `【老闆總覽：${getCoachLabelByUid(currentUser.uid)}】` : `【教練：${getCoachLabelByUid(currentUser.uid)}】`)
    : '';

  if (!cls) {
    el.textContent = `${rolePrefix}未使用班別模式`;
    return;
  }
  const count = (cls.dates || []).length;
  const ownerTag = isOwner ? ` · 管理：${getCoachLabelByUid(cls.ownerUid)}` : '';
  el.textContent = `${rolePrefix}${cls.name}${cls.time ? ` · ${cls.time}` : ''}${ownerTag} · 已選 ${count} 個上課日`;
}

// ==================== 視圖切換 ====================
function showSetupView() {
  document.getElementById('viewSetup').classList.remove('hidden');
  document.getElementById('viewWorkspace').classList.add('hidden');
  updateHeaderSubtitle();
  renderClassList();
  renderCalendar();
}

function showWorkspaceView() {
  const cls = getActiveClass();
  if (!cls) activeAttendanceDate = '';
  else if (!activeAttendanceDate || !(cls.dates || []).includes(activeAttendanceDate)) {
    activeAttendanceDate = (cls.dates && cls.dates[0]) || '';
  }
  document.getElementById('viewSetup').classList.add('hidden');
  document.getElementById('viewWorkspace').classList.remove('hidden');
  updateHeaderSubtitle();
  document.getElementById('autoSyncLeaveCheckbox').checked = autoSyncLeave;
  renderKPIs();
  switchWorkspaceTab(workspaceTab);
}

function enterWorkspaceFromSetup() {
  const cls = getActiveClass();
  if (!cls || !cls.dates || cls.dates.length === 0) {
    workspaceTab = 'roster';
    showWorkspaceView();
    return;
  }
  activeAttendanceDate = cls.dates[0];
  workspaceTab = 'attendance';
  showWorkspaceView();
}

// ==================== 班別管理 ====================
function renderClassList() {
  const container = document.getElementById('classListContainer');
  if (!classes.length) {
    container.innerHTML = '<div class="rounded-xl border border-dashed border-slate-300 p-5 text-center text-sm text-slate-400">目前沒有班別。可直接管理學員，班別不是必填。</div>';
    return;
  }
  container.innerHTML = classes.map(cls => {
    const isActive = cls.id === activeClassId;
    const stuCount = students.filter(s => s.classId === cls.id).length;
    const dateCount = (cls.dates || []).length;
    const coachBadge = isOwner
      ? `<span class="text-[11px] px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 font-bold">負責：${escapeHtml(getCoachLabelByUid(cls.ownerUid))}</span>`
      : '';

    return `
      <div onclick="selectClass('${cls.id}')" class="cursor-pointer rounded-2xl border p-3.5 transition ${
        isActive
          ? 'border-court-600 bg-court-50/70 ring-2 ring-court-500/25'
          : 'border-slate-200 bg-white hover:border-slate-300'
      }">
        <div class="flex items-start justify-between gap-2">
          <div>
            <div class="flex items-center gap-2 flex-wrap">
              <span class="font-extrabold text-slate-900 text-sm sm:text-base">${escapeHtml(cls.name)}</span>
              ${isActive ? '<span class="text-[11px] px-2 py-0.5 rounded-full bg-court-600 text-white font-bold">目前選擇</span>' : ''}
              ${coachBadge}
            </div>
            <p class="text-xs text-slate-500 mt-0.5">${escapeHtml(cls.time || '未設定時段')} · ${escapeHtml(cls.court || '未設定場地')}</p>
            <div class="flex items-center gap-3 mt-2 text-xs font-semibold text-slate-600">
              <span><i class="fa-solid fa-users text-court-600 mr-1"></i>${stuCount} 位學員</span>
              <span><i class="fa-solid fa-calendar-check text-amber-600 mr-1"></i>${dateCount} 天上課日</span>
            </div>
          </div>
          <div class="flex items-center gap-1" onclick="event.stopPropagation()">
            <button type="button" onclick="openClassModal('${cls.id}')" class="p-2 rounded-lg text-slate-500 hover:bg-slate-100 hover:text-slate-900" title="編輯班別">
              <i class="fa-solid fa-pen"></i>
            </button>
            <button type="button" onclick="deleteClass('${cls.id}')" class="p-2 rounded-lg text-slate-400 hover:bg-rose-50 hover:text-rose-600" title="刪除班別">
              <i class="fa-solid fa-trash"></i>
            </button>
          </div>
        </div>
      </div>
    `;
  }).join('');
}

function selectClass(classId) {
  activeClassId = classId;
  const cls = getActiveClass();
  activeAttendanceDate = (cls && cls.dates && cls.dates[0]) || '';
  if (cls && cls.dates && cls.dates.length) {
    const [y, m] = cls.dates[0].split('-').map(Number);
    calendarYear = y;
    calendarMonth = m - 1;
  }
  saveData();
  updateHeaderSubtitle();
  renderClassList();
  renderCalendar();
}

function populateAssigneeSelect(selectedUid = '') {
  const select = document.getElementById('classAssigneeSelect');
  const customInput = document.getElementById('classAssigneeCustomUidInput');
  if (!select || !customInput) return;

  const coachUids = Object.keys(coachProfiles).filter(uidKey => {
    if (uidKey === OWNER_UID) return false;
    const prof = coachProfiles[uidKey] || {};
    return Boolean(prof.hasData || prof.email || prof.displayName || prof.name);
  });
  const options = [
    `<option value="${OWNER_UID}">自己（老闆）</option>`,
    ...coachUids.map(uidKey => `<option value="${uidKey}">${escapeHtml(getCoachLabelByUid(uidKey))} (${uidKey.slice(0, 6)})</option>`),
    `<option value="__custom__">手動輸入教練 UID...</option>`
  ];
  select.innerHTML = options.join('');

  if (!selectedUid || selectedUid === OWNER_UID) {
    select.value = OWNER_UID;
    customInput.classList.add('hidden');
    customInput.value = '';
  } else if (coachUids.includes(selectedUid)) {
    select.value = selectedUid;
    customInput.classList.add('hidden');
    customInput.value = '';
  } else {
    select.value = '__custom__';
    customInput.classList.remove('hidden');
    customInput.value = selectedUid;
  }
}

function toggleCustomAssigneeUid() {
  const select = document.getElementById('classAssigneeSelect');
  const customInput = document.getElementById('classAssigneeCustomUidInput');
  if (!select || !customInput) return;
  customInput.classList.toggle('hidden', select.value !== '__custom__');
}

function openClassModal(classId = '') {
  document.getElementById('classEditId').value = classId;
  const assignSection = document.getElementById('ownerAssignSection');
  if (assignSection) assignSection.classList.toggle('hidden', !isOwner);

  if (classId) {
    const cls = classes.find(c => c.id === classId);
    if (!cls) return;
    document.getElementById('classModalTitle').textContent = '編輯羽球班別';
    document.getElementById('classNameInput').value = cls.name;
    document.getElementById('classTimeInput').value = cls.time || '';
    document.getElementById('classCourtInput').value = cls.court || '';
    if (isOwner) populateAssigneeSelect(cls.ownerUid || OWNER_UID);
  } else {
    document.getElementById('classModalTitle').textContent = '新增羽球班別';
    document.getElementById('classNameInput').value = '';
    document.getElementById('classTimeInput').value = '';
    document.getElementById('classCourtInput').value = '';
    if (isOwner) populateAssigneeSelect(OWNER_UID);
  }
  document.getElementById('classModal').classList.remove('hidden');
}

function closeClassModal() {
  document.getElementById('classModal').classList.add('hidden');
}

function saveClassForm(e) {
  e.preventDefault();
  const id = document.getElementById('classEditId').value;
  const name = document.getElementById('classNameInput').value.trim();
  const time = document.getElementById('classTimeInput').value.trim();
  const court = document.getElementById('classCourtInput').value.trim();
  if (!name) return;

  let ownerUid = currentUser ? currentUser.uid : '';
  if (isOwner) {
    const selVal = document.getElementById('classAssigneeSelect').value;
    if (selVal === '__custom__') {
      ownerUid = document.getElementById('classAssigneeCustomUidInput').value.trim() || OWNER_UID;
    } else {
      ownerUid = selVal || OWNER_UID;
    }
  }

  if (id) {
    const cls = classes.find(c => c.id === id);
    if (cls) {
      if (isOwner && cls.ownerUid && cls.ownerUid !== ownerUid) {
        previousOwnerByClassId[cls.id] = cls.ownerUid;
      }
      cls.name = name;
      cls.time = time;
      cls.court = court;
      cls.ownerUid = ownerUid;
      cls.coachName = getCoachLabelByUid(ownerUid);
      students.forEach(stu => {
        if (stu.classId === cls.id) stu.ownerUid = ownerUid;
      });
    }
    showToast('已更新班別資訊');
  } else {
    const newCls = {
      id: uid('cls'),
      name,
      time,
      court,
      dates: [],
      ownerUid,
      coachName: getCoachLabelByUid(ownerUid)
    };
    classes.push(newCls);
    activeClassId = newCls.id;
    showToast(isOwner && ownerUid !== OWNER_UID ? `已新增並指派給「${getCoachLabelByUid(ownerUid)}」` : '已新增班別');
  }
  saveData();
  closeClassModal();
  updateHeaderSubtitle();
  renderClassList();
  renderCalendar();
}

function deleteClass(classId) {
  const cls = classes.find(c => c.id === classId);
  openConfirmModal(
    '刪除班別',
    `確定要刪除「${cls?.name || ''}」嗎？該班別的點名紀錄也會一併移除。`,
    [
      { label: '取消', className: 'px-4 py-2 rounded-xl text-sm font-semibold text-slate-600 hover:bg-slate-100' },
      {
        label: '確定刪除',
        className: 'px-4 py-2 rounded-xl text-sm font-bold bg-rose-600 text-white',
        onClick: () => {
          classes = classes.filter(c => c.id !== classId);
          students.forEach(stu => { if (stu.classId === classId) stu.classId = ''; });
          delete attendanceRecords[classId];
          if (activeClassId === classId) {
            activeClassId = classes[0]?.id || '';
            activeAttendanceDate = classes[0]?.dates?.[0] || '';
          }
          saveData();
          updateHeaderSubtitle();
          renderClassList();
          renderCalendar();
          showToast('已刪除班別', 'info');
        }
      }
    ]
  );
}

// ==================== 月曆上課日期選擇 ====================
function changeCalendarMonth(delta) {
  calendarMonth += delta;
  if (calendarMonth < 0) {
    calendarMonth = 11;
    calendarYear -= 1;
  } else if (calendarMonth > 11) {
    calendarMonth = 0;
    calendarYear += 1;
  }
  renderCalendar();
}

function toggleCalendarDate(dateStr) {
  const cls = getActiveClass();
  if (!cls) return;
  cls.dates = cls.dates || [];
  const idx = cls.dates.indexOf(dateStr);
  if (idx >= 0) {
    cls.dates.splice(idx, 1);
  } else {
    cls.dates.push(dateStr);
    cls.dates.sort();
  }
  saveData();
  updateHeaderSubtitle();
  renderClassList();
  renderCalendar();
}

function toggleWeekdayInMonth(weekday) {
  const cls = getActiveClass();
  if (!cls) return;
  cls.dates = cls.dates || [];
  const daysInMonth = new Date(calendarYear, calendarMonth + 1, 0).getDate();
  const targetDates = [];
  for (let d = 1; d <= daysInMonth; d++) {
    const dt = new Date(calendarYear, calendarMonth, d);
    if (dt.getDay() === weekday) {
      targetDates.push(formatDateStr(calendarYear, calendarMonth, d));
    }
  }
  const allSelected = targetDates.length > 0 && targetDates.every(ds => cls.dates.includes(ds));
  if (allSelected) {
    cls.dates = cls.dates.filter(ds => !targetDates.includes(ds));
  } else {
    cls.dates = Array.from(new Set([...cls.dates, ...targetDates])).sort();
  }
  saveData();
  updateHeaderSubtitle();
  renderClassList();
  renderCalendar();
}

function clearCurrentMonthDates() {
  const cls = getActiveClass();
  if (!cls || !cls.dates) return;
  const prefix = `${calendarYear}-${String(calendarMonth + 1).padStart(2, '0')}-`;
  cls.dates = cls.dates.filter(ds => !ds.startsWith(prefix));
  saveData();
  updateHeaderSubtitle();
  renderClassList();
  renderCalendar();
}

function renderCalendar() {
  const cls = getActiveClass();
  if (!cls) {
    document.getElementById('calendarClassTitle').textContent = '上課日期月曆（選用班別後可設定）';
    document.getElementById('selectedDatesCount').textContent = '0';
    document.getElementById('calendarMonthLabel').textContent = `${calendarYear} 年 ${calendarMonth + 1} 月`;
    document.getElementById('calendarGrid').innerHTML = '<div class="col-span-7 text-center py-8 text-sm text-slate-400">目前沒有建立班別。若不需要班別，可直接進入學員名冊。</div>';
    document.getElementById('selectedDatesChips').innerHTML = '<span class="text-xs text-slate-400">未使用班別模式</span>';
    return;
  }
  const selected = new Set(cls.dates || []);
  document.getElementById('calendarClassTitle').textContent = `${cls.name} · 上課日期月曆`;
  document.getElementById('calendarMonthLabel').textContent = `${calendarYear} 年 ${calendarMonth + 1} 月`;
  document.getElementById('selectedDatesCount').textContent = selected.size;

  const firstDay = new Date(calendarYear, calendarMonth, 1).getDay();
  const daysInMonth = new Date(calendarYear, calendarMonth + 1, 0).getDate();
  const todayStr = formatDateStr(now.getFullYear(), now.getMonth(), now.getDate());

  const grid = document.getElementById('calendarGrid');
  const cells = [];

  for (let i = 0; i < firstDay; i++) {
    cells.push('<div class="h-11 rounded-xl bg-slate-50/50"></div>');
  }

  for (let d = 1; d <= daysInMonth; d++) {
    const ds = formatDateStr(calendarYear, calendarMonth, d);
    const isSelected = selected.has(ds);
    const isToday = ds === todayStr;

    cells.push(`
      <button type="button" onclick="toggleCalendarDate('${ds}')" class="h-11 rounded-xl font-bold text-sm flex flex-col items-center justify-center transition border ${
        isSelected
          ? 'bg-court-600 text-white border-court-700 shadow-sm'
          : isToday
            ? 'bg-amber-50 text-amber-800 border-amber-300 hover:bg-amber-100'
            : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-100'
      }">
        <span>${d}</span>
        ${isSelected ? '<span class="text-[9px] leading-none opacity-90">上課</span>' : ''}
      </button>
    `);
  }
  grid.innerHTML = cells.join('');

  const chips = document.getElementById('selectedDatesChips');
  if (!cls.dates || cls.dates.length === 0) {
    chips.innerHTML = '<span class="text-xs text-slate-400">尚未勾選任何上課日期</span>';
  } else {
    chips.innerHTML = cls.dates.map(ds => `
      <span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-court-50 text-court-800 border border-court-200 text-xs font-bold">
        <span>${ds} (週${getWeekdayLabel(ds)})</span>
        <button type="button" onclick="toggleCalendarDate('${ds}')" class="hover:text-rose-600" title="移除">
          <i class="fa-solid fa-xmark"></i>
        </button>
      </span>
    `).join('');
  }
}

// ==================== 工作區：KPI、點名、請假連動 ====================
function renderKPIs() {
  const cls = getActiveClass();
  const classStudents = cls ? students.filter(s => s.classId === cls.id) : students;
  const total = classStudents.length;
  const monthlyCount = classStudents.filter(s => s.paymentType === 'monthly').length;
  const unpaidCount = classStudents.filter(s => !s.paid).length;
  const leaveTotal = classStudents.reduce((sum, s) => sum + (Number(s.leaveCount) || 0), 0);
  const renewCount = classStudents.filter(s => s.renewal === 'renew').length;

  document.getElementById('kpiGrid').innerHTML = `
    <div class="bg-white rounded-2xl border border-slate-200 p-4 shadow-sm">
      <p class="text-xs font-semibold text-slate-500">${cls ? '本班學員數' : '全體學員數'}</p>
      <p class="text-2xl font-extrabold text-slate-900 mt-1">${total} <span class="text-xs font-normal text-slate-400">人</span></p>
    </div>
    <div class="bg-white rounded-2xl border border-slate-200 p-4 shadow-sm">
      <p class="text-xs font-semibold text-slate-500">月繳學員</p>
      <p class="text-2xl font-extrabold text-court-700 mt-1">${monthlyCount} <span class="text-xs font-normal text-slate-400">人</span></p>
    </div>
    <div class="bg-white rounded-2xl border border-slate-200 p-4 shadow-sm">
      <p class="text-xs font-semibold text-slate-500">未繳費提醒</p>
      <p class="text-2xl font-extrabold ${unpaidCount ? 'text-rose-600' : 'text-slate-900'} mt-1">${unpaidCount} <span class="text-xs font-normal text-slate-400">人</span></p>
    </div>
    <div class="bg-white rounded-2xl border border-slate-200 p-4 shadow-sm">
      <p class="text-xs font-semibold text-slate-500">月繳累計請假</p>
      <p class="text-2xl font-extrabold text-amber-600 mt-1">${leaveTotal} <span class="text-xs font-normal text-slate-400">次</span></p>
    </div>
    <div class="bg-white rounded-2xl border border-slate-200 p-4 shadow-sm col-span-2 lg:col-span-1">
      <p class="text-xs font-semibold text-slate-500">下月確定續上</p>
      <p class="text-2xl font-extrabold text-slate-900 mt-1">${renewCount} <span class="text-xs font-normal text-slate-400">人</span></p>
    </div>
  `;
}

function switchWorkspaceTab(tab) {
  workspaceTab = tab;
  const tabAtt = document.getElementById('tabAttendance');
  const tabRos = document.getElementById('tabRoster');
  const panelAtt = document.getElementById('panelAttendance');
  const panelRos = document.getElementById('panelRoster');

  if (tab === 'attendance') {
    tabAtt.className = 'px-4 py-2.5 rounded-xl text-xs sm:text-sm font-bold bg-court-600 text-white shadow transition flex items-center gap-2';
    tabRos.className = 'px-4 py-2.5 rounded-xl text-xs sm:text-sm font-bold text-slate-600 hover:bg-slate-100 transition flex items-center gap-2';
    panelAtt.classList.remove('hidden');
    panelRos.classList.add('hidden');
    renderAttendance();
  } else {
    tabRos.className = 'px-4 py-2.5 rounded-xl text-xs sm:text-sm font-bold bg-court-600 text-white shadow transition flex items-center gap-2';
    tabAtt.className = 'px-4 py-2.5 rounded-xl text-xs sm:text-sm font-bold text-slate-600 hover:bg-slate-100 transition flex items-center gap-2';
    panelRos.classList.remove('hidden');
    panelAtt.classList.add('hidden');
    renderRoster();
  }
}

function setAttendanceMode(mode) {
  attendanceMode = mode;
  const singleBtn = document.getElementById('modeSingleBtn');
  const matrixBtn = document.getElementById('modeMatrixBtn');
  const singlePanel = document.getElementById('singleAttendancePanel');
  const matrixPanel = document.getElementById('matrixAttendancePanel');

  if (mode === 'single') {
    singleBtn.className = 'px-3.5 py-2 rounded-xl text-xs sm:text-sm font-bold bg-slate-900 text-white transition';
    matrixBtn.className = 'px-3.5 py-2 rounded-xl text-xs sm:text-sm font-bold bg-slate-100 text-slate-700 hover:bg-slate-200 transition';
    singlePanel.classList.remove('hidden');
    matrixPanel.classList.add('hidden');
  } else {
    matrixBtn.className = 'px-3.5 py-2 rounded-xl text-xs sm:text-sm font-bold bg-slate-900 text-white transition';
    singleBtn.className = 'px-3.5 py-2 rounded-xl text-xs sm:text-sm font-bold bg-slate-100 text-slate-700 hover:bg-slate-200 transition';
    matrixPanel.classList.remove('hidden');
    singlePanel.classList.add('hidden');
  }
  renderAttendance();
}

function toggleAutoSyncLeave(checked) {
  autoSyncLeave = checked;
  saveData();
  showToast(checked ? '已開啟月繳請假自動連動' : '已關閉月繳請假自動連動', 'info');
}

function recalculateMonthlyLeavesForClass(classId) {
  const records = attendanceRecords[classId] || {};
  students.forEach(stu => {
    if (stu.classId !== classId || stu.paymentType !== 'monthly') return;
    let cnt = 0;
    Object.values(records).forEach(dayMap => {
      if (dayMap && dayMap[stu.id] === 'leave') cnt++;
    });
    stu.leaveCount = cnt;
  });
}

function setAttendanceStatus(studentId, dateStr, status) {
  const cls = getActiveClass();
  if (!dateStr) return;
  activeAttendanceDate = dateStr; // 確保點名與雲端回推後停留在同一天

  const recordKey = cls ? cls.id : '__general__';
  attendanceRecords[recordKey] = attendanceRecords[recordKey] || {};
  attendanceRecords[recordKey][dateStr] = attendanceRecords[recordKey][dateStr] || {};
  const current = attendanceRecords[recordKey][dateStr][studentId];
  if (current === status) {
    delete attendanceRecords[recordKey][dateStr][studentId];
  } else {
    attendanceRecords[recordKey][dateStr][studentId] = status;
  }

  if (autoSyncLeave && cls) {
    recalculateMonthlyLeavesForClass(cls.id);
  }
  saveData();
  renderKPIs();
  renderAttendance();
}

function markAllPresentOnActiveDate() {
  const cls = getActiveClass();
  if (!activeAttendanceDate) return;
  const recordKey = cls ? cls.id : '__general__';
  const classStudents = cls ? students.filter(s => s.classId === cls.id) : students;
  attendanceRecords[recordKey] = attendanceRecords[recordKey] || {};
  attendanceRecords[recordKey][activeAttendanceDate] = attendanceRecords[recordKey][activeAttendanceDate] || {};
  classStudents.forEach(stu => {
    if (attendanceRecords[recordKey][activeAttendanceDate][stu.id] !== 'leave') {
      attendanceRecords[recordKey][activeAttendanceDate][stu.id] = 'present';
    }
  });
  if (autoSyncLeave && cls) recalculateMonthlyLeavesForClass(cls.id);
  saveData();
  renderKPIs();
  renderAttendance();
  showToast(`已將 ${activeAttendanceDate} 其餘學員標記出席`);
}

function renderAttendance() {
  const cls = getActiveClass();
  const dates = cls ? (cls.dates || []) : [];
  const classStudents = cls ? students.filter(s => s.classId === cls.id) : students;

  const strip = document.getElementById('dateSelectorStrip');
  if (!dates.length) {
    strip.innerHTML = '<span class="text-xs text-amber-700 font-semibold">尚未設定上課日期；建立班別並設定日期後即可點名。</span>';
  } else {
    if (!dates.includes(activeAttendanceDate)) activeAttendanceDate = dates[0];
    strip.innerHTML = dates.map(ds => {
      const active = ds === activeAttendanceDate;
      return `
        <button type="button" onclick="activeAttendanceDate='${ds}'; renderAttendance();" class="px-3 py-1.5 rounded-xl text-xs font-bold shrink-0 transition border ${
          active ? 'bg-court-600 text-white border-court-700' : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
        }">${ds} (週${getWeekdayLabel(ds)})</button>
      `;
    }).join('');
  }

  if (attendanceMode === 'single') {
    const list = document.getElementById('singleAttendanceList');
    if (!classStudents.length) {
      list.innerHTML = '<div class="col-span-full text-center py-8 text-slate-400 text-sm">此班別尚無學員，請點擊右上角「新增學員」。</div>';
      return;
    }
    const recordKey = cls ? cls.id : '__general__';
    const dayMap = (attendanceRecords[recordKey] && attendanceRecords[recordKey][activeAttendanceDate]) || {};

    list.innerHTML = classStudents.map(stu => {
      const status = dayMap[stu.id] || '';
      const ageVal = getStudentAgeValue(stu);
      const ageLabel = ageVal !== null ? `${ageVal} 歲` : '年齡未填';
      const payBadge = stu.paymentType === 'monthly'
        ? '<span class="text-[11px] px-2 py-0.5 rounded-full bg-indigo-50 text-indigo-700 font-bold">月繳</span>'
        : '<span class="text-[11px] px-2 py-0.5 rounded-full bg-amber-50 text-amber-700 font-bold">單次</span>';
      const paidBadge = stu.paid
        ? '<span class="text-[11px] px-2 py-0.5 rounded-full bg-court-50 text-court-700 font-bold">已繳費</span>'
        : '<span class="text-[11px] px-2 py-0.5 rounded-full bg-rose-50 text-rose-700 font-bold">未繳費</span>';

      return `
        <div class="rounded-2xl border ${status === 'leave' ? 'border-slate-900 bg-slate-50' : 'border-slate-200 bg-slate-50/40'} p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <div class="flex items-center gap-2 flex-wrap">
              <span class="font-extrabold text-slate-900 text-sm sm:text-base">${escapeHtml(stu.name)}</span>
              ${payBadge}
              ${paidBadge}
            </div>
            <p class="text-xs text-slate-500 mt-1">
              ${ageLabel} · ${stu.paymentType === 'monthly' ? `月繳請假：<strong>${stu.leaveCount || 0}</strong> 次` : '單次上課'}
              ${stu.notes ? ` · ${escapeHtml(stu.notes)}` : ''}
            </p>
          </div>
          <div class="flex items-center gap-1.5 shrink-0">
            <button type="button" ${!activeAttendanceDate ? 'disabled' : ''} onclick="setAttendanceStatus('${stu.id}', '${activeAttendanceDate}', 'present')" class="px-3 py-2 rounded-xl text-xs font-bold transition border ${
              status === 'present' ? 'bg-court-600 text-white border-court-700' : 'bg-white text-slate-700 border-slate-200 hover:bg-court-50'
            }">出席</button>
            <button type="button" ${!activeAttendanceDate ? 'disabled' : ''} onclick="setAttendanceStatus('${stu.id}', '${activeAttendanceDate}', 'leave')" class="px-3 py-2 rounded-xl text-xs font-bold transition border ${
              status === 'leave' ? 'bg-slate-950 text-white border-slate-950 shadow-sm' : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-100'
            }">請假</button>
            <button type="button" ${!activeAttendanceDate ? 'disabled' : ''} onclick="setAttendanceStatus('${stu.id}', '${activeAttendanceDate}', 'absent')" class="px-3 py-2 rounded-xl text-xs font-bold transition border ${
              status === 'absent' ? 'bg-rose-600 text-white border-rose-700' : 'bg-white text-slate-700 border-slate-200 hover:bg-rose-50'
            }">缺席</button>
          </div>
        </div>
      `;
    }).join('');
  } else {
    const table = document.getElementById('matrixTable');
    const recordKey = cls ? cls.id : '__general__';
    const records = attendanceRecords[recordKey] || {};
    const headerCols = dates.map(ds => (
      `<th class="px-2.5 py-2 border border-slate-200 text-center whitespace-nowrap bg-slate-50">${ds.slice(5)}<br><span class="text-[10px] text-slate-400">週${getWeekdayLabel(ds)}</span></th>`
    )).join('');

    const rows = classStudents.map(stu => {
      const cells = dates.map(ds => {
        const st = (records[ds] && records[ds][stu.id]) || '';
        const label = st === 'present' ? '出' : st === 'leave' ? '假' : st === 'absent' ? '缺' : '—';
        const clsStyle = st === 'present'
          ? 'bg-court-100 text-court-800 font-extrabold'
          : st === 'leave'
            ? 'bg-slate-950 text-white font-extrabold'
            : st === 'absent'
              ? 'bg-rose-100 text-rose-800 font-extrabold'
              : 'text-slate-300';
        const nextStatus = st === '' ? 'present' : st === 'present' ? 'leave' : st === 'leave' ? 'absent' : '';
        return `<td onclick="setAttendanceStatus('${stu.id}', '${ds}', '${nextStatus}')" class="px-2 py-2 border border-slate-200 text-center cursor-pointer hover:ring-2 hover:ring-court-400/50 ${clsStyle}">${label}</td>`;
      }).join('');
      return `
        <tr>
          <td class="sticky-col bg-white px-3 py-2 border border-slate-200 font-bold text-slate-900 whitespace-nowrap">${escapeHtml(stu.name)}</td>
          <td class="px-2 py-2 border border-slate-200 text-center whitespace-nowrap">${stu.paymentType === 'monthly' ? `${stu.leaveCount || 0}次` : '單次'}</td>
          ${cells}
        </tr>
      `;
    }).join('');

    table.innerHTML = `
      <thead>
        <tr>
          <th class="sticky-col bg-slate-100 px-3 py-2 border border-slate-200 text-left">學員</th>
          <th class="px-2 py-2 border border-slate-200 bg-slate-100 text-center">請假</th>
          ${headerCols}
        </tr>
      </thead>
      <tbody>${rows || '<tr><td colspan="10" class="p-6 text-center text-slate-400">尚無學員資料</td></tr>'}</tbody>
    `;
  }
}

// ==================== 學員名冊管理 ====================
function renderRoster() {
  const cls = getActiveClass();
  const q = (document.getElementById('rosterSearchInput').value || '').trim().toLowerCase();
  const payType = document.getElementById('rosterPaymentTypeFilter').value;
  const paidFilter = document.getElementById('rosterPaidFilter').value;
  const renewalFilter = document.getElementById('rosterRenewalFilter').value;
  const sortMode = document.getElementById('rosterSortSelect')?.value || 'default';
  const showAll = document.getElementById('rosterScopeAllCheckbox').checked;

  const filtered = students.filter(stu => {
    if (cls && !showAll && stu.classId !== cls.id) return false;
    if (payType !== 'all' && stu.paymentType !== payType) return false;
    if (paidFilter === 'paid' && !stu.paid) return false;
    if (paidFilter === 'unpaid' && stu.paid) return false;
    if (renewalFilter !== 'all' && stu.renewal !== renewalFilter) return false;
    if (q) {
      const ageVal = getStudentAgeValue(stu);
      const ageStr = ageVal !== null ? `${ageVal}歲` : '';
      const hay = `${stu.name} ${ageStr} ${stu.emergencyName || ''} ${stu.emergencyPhone || ''} ${stu.notes || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  if (sortMode === 'age_asc' || sortMode === 'age_desc') {
    const dir = sortMode === 'age_asc' ? 1 : -1;
    filtered.sort((a, b) => {
      const ageA = getStudentAgeValue(a);
      const ageB = getStudentAgeValue(b);
      if (ageA === null && ageB === null) return String(a.name || '').localeCompare(String(b.name || ''), 'zh-Hant');
      if (ageA === null) return 1;
      if (ageB === null) return -1;
      if (ageA !== ageB) return (ageA - ageB) * dir;
      return String(a.name || '').localeCompare(String(b.name || ''), 'zh-Hant');
    });
  }

  const container = document.getElementById('rosterCardsContainer');
  if (!filtered.length) {
    container.innerHTML = '<div class="col-span-full text-center py-10 text-slate-400 text-sm">沒有符合條件的學員</div>';
    return;
  }

  container.innerHTML = filtered.map(stu => {
    const stuCls = classes.find(c => c.id === stu.classId);
    const ageVal = getStudentAgeValue(stu);
    const ageBadge = ageVal !== null
      ? `<span class="text-[11px] px-2 py-0.5 rounded-full bg-slate-100 text-slate-700 font-bold">${ageVal} 歲</span>`
      : '';
    const renewalMap = {
      renew: '<span class="text-[11px] px-2 py-0.5 rounded-full bg-court-50 text-court-700 font-bold">下月：續上</span>',
      pending: '<span class="text-[11px] px-2 py-0.5 rounded-full bg-amber-50 text-amber-700 font-bold">下月：待確認</span>',
      stop: '<span class="text-[11px] px-2 py-0.5 rounded-full bg-rose-50 text-rose-700 font-bold">下月：不續上</span>'
    };
    const cleanPhone = String(stu.emergencyPhone || '').replace(/[^0-9+]/g, '');

    return `
      <div class="rounded-2xl border border-slate-200 p-4 bg-white shadow-xs flex flex-col justify-between gap-3">
        <div class="space-y-2">
          <div class="flex items-start justify-between gap-2">
            <div>
              <div class="flex items-center gap-2 flex-wrap">
                <h3 class="font-extrabold text-slate-900 text-base">${escapeHtml(stu.name)}</h3>
                ${ageBadge}
              </div>
              <p class="text-xs text-slate-500">${escapeHtml(stuCls?.name || '未分班')}${isOwner ? ` · 教練：${escapeHtml(getCoachLabelByUid(stu.ownerUid || stuCls?.ownerUid))}` : ''}</p>
            </div>
            <div class="flex items-center gap-1">
              <button type="button" onclick="openStudentModal('${stu.id}')" class="p-2 rounded-lg text-slate-500 hover:bg-slate-100" title="編輯">
                <i class="fa-solid fa-pen"></i>
              </button>
              <button type="button" onclick="deleteStudent('${stu.id}')" class="p-2 rounded-lg text-slate-400 hover:bg-rose-50 hover:text-rose-600" title="刪除">
                <i class="fa-solid fa-trash"></i>
              </button>
            </div>
          </div>

          <div class="flex flex-wrap items-center gap-1.5">
            <span class="text-[11px] px-2 py-0.5 rounded-full font-bold ${stu.paymentType === 'monthly' ? 'bg-indigo-50 text-indigo-700' : 'bg-amber-50 text-amber-700'}">
              ${stu.paymentType === 'monthly' ? '月繳' : '單次上課'}
            </span>
            <button type="button" onclick="toggleStudentPaid('${stu.id}')" class="text-[11px] px-2 py-0.5 rounded-full font-bold transition ${
              stu.paid ? 'bg-court-100 text-court-800 hover:bg-court-200' : 'bg-rose-100 text-rose-800 hover:bg-rose-200'
            }">${stu.paid ? '已繳費' : '未繳費'}</button>
            ${renewalMap[stu.renewal] || renewalMap.pending}
          </div>

          <div class="text-xs text-slate-600 space-y-1 pt-1">
            <p>
              <i class="fa-solid fa-phone-volume text-slate-400 mr-1.5"></i>
              緊急聯絡：<strong>${escapeHtml(stu.emergencyName || '未填')}</strong>
              ${cleanPhone ? `<a href="tel:${cleanPhone}" class="ml-1.5 text-court-700 font-bold underline">${escapeHtml(stu.emergencyPhone)}</a>` : ''}
            </p>
            ${stu.notes ? `<p class="text-slate-500"><i class="fa-regular fa-note-sticky text-slate-400 mr-1.5"></i>${escapeHtml(stu.notes)}</p>` : ''}
          </div>
        </div>

        ${stu.paymentType === 'monthly' ? `
          <div class="flex items-center justify-between pt-2.5 border-t border-slate-100 text-xs">
            <span class="font-semibold text-slate-600">月繳請假次數：<strong>${stu.leaveCount || 0}</strong> 次</span>
            <div class="flex items-center gap-1">
              <button type="button" onclick="adjustLeaveCount('${stu.id}', -1)" class="w-7 h-7 rounded-lg bg-slate-100 hover:bg-slate-200 font-bold">-</button>
              <button type="button" onclick="adjustLeaveCount('${stu.id}', 1)" class="w-7 h-7 rounded-lg bg-slate-100 hover:bg-slate-200 font-bold">+</button>
            </div>
          </div>
        ` : ''}
      </div>
    `;
  }).join('');
}

function toggleStudentPaid(studentId) {
  const stu = students.find(s => s.id === studentId);
  if (!stu) return;
  stu.paid = !stu.paid;
  saveData();
  renderKPIs();
  renderRoster();
  renderAttendance();
  showToast(`${stu.name} 已標記為${stu.paid ? '已繳費' : '未繳費'}`);
}

function adjustLeaveCount(studentId, delta) {
  const stu = students.find(s => s.id === studentId);
  if (!stu) return;
  stu.leaveCount = Math.max(0, (Number(stu.leaveCount) || 0) + delta);
  saveData();
  renderKPIs();
  renderRoster();
  renderAttendance();
}

function renderStudentLeaveDatesPicker() {
  const container = document.getElementById('studentLeaveDatesContainer');
  const hint = document.getElementById('studentLeaveDatesHint');
  const classId = document.getElementById('studentClassSelect').value;
  if (!container) return;

  const cls = classes.find(c => c.id === classId);
  const dates = (cls && Array.isArray(cls.dates)) ? cls.dates : [];

  if (!classId || !dates.length) {
    if (hint) hint.textContent = '請先選擇有設定上課日期的班別';
    container.innerHTML = '<span class="text-xs text-slate-400">此班別尚未設定上課日期</span>';
    return;
  }

  if (hint) hint.textContent = `已選 ${modalSelectedLeaveDates.size} 天請假`;
  container.innerHTML = dates.map(ds => {
    const active = modalSelectedLeaveDates.has(ds);
    return `
      <button type="button" onclick="toggleStudentLeaveDateInModal('${ds}')" class="px-2.5 py-1.5 rounded-xl text-xs font-bold border transition ${
        active
          ? 'bg-slate-950 text-white border-slate-950 shadow-sm'
          : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
      }">
        ${ds.slice(5)} (週${getWeekdayLabel(ds)})${active ? ' · 假' : ''}
      </button>
    `;
  }).join('');
}

function toggleStudentLeaveDateInModal(dateStr) {
  if (modalSelectedLeaveDates.has(dateStr)) {
    modalSelectedLeaveDates.delete(dateStr);
  } else {
    modalSelectedLeaveDates.add(dateStr);
  }
  const paymentType = document.getElementById('studentPaymentTypeSelect').value;
  if (autoSyncLeave && paymentType === 'monthly') {
    document.getElementById('studentLeaveCountInput').value = modalSelectedLeaveDates.size;
  }
  renderStudentLeaveDatesPicker();
}

function openStudentModal(studentId = '') {
  const select = document.getElementById('studentClassSelect');
  select.innerHTML = '<option value="">不指定班別</option>' + classes.map(c => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join('');

  document.getElementById('studentEditId').value = studentId;
  modalSelectedLeaveDates = new Set();

  if (studentId) {
    const stu = students.find(s => s.id === studentId);
    if (!stu) return;
    const ageVal = getStudentAgeValue(stu);
    document.getElementById('studentModalTitle').textContent = '編輯學員資料';
    document.getElementById('studentNameInput').value = stu.name;
    document.getElementById('studentAgeInput').value = ageVal !== null ? ageVal : '';
    select.value = stu.classId;
    document.getElementById('studentPaymentTypeSelect').value = stu.paymentType || 'monthly';
    document.getElementById('studentPaidSelect').value = stu.paid ? 'paid' : 'unpaid';
    document.getElementById('studentLeaveCountInput').value = stu.leaveCount || 0;
    document.getElementById('studentEmergencyNameInput').value = stu.emergencyName || '';
    document.getElementById('studentEmergencyPhoneInput').value = stu.emergencyPhone || '';
    document.getElementById('studentRenewalSelect').value = stu.renewal || 'pending';
    document.getElementById('studentNotesInput').value = stu.notes || '';

    const records = attendanceRecords[stu.classId] || {};
    Object.keys(records).forEach(ds => {
      if (records[ds] && records[ds][stu.id] === 'leave') {
        modalSelectedLeaveDates.add(ds);
      }
    });
  } else {
    document.getElementById('studentModalTitle').textContent = '新增學員';
    document.getElementById('studentNameInput').value = '';
    document.getElementById('studentAgeInput').value = '';
    select.value = activeClassId || '';
    document.getElementById('studentPaymentTypeSelect').value = 'monthly';
    document.getElementById('studentPaidSelect').value = 'paid';
    document.getElementById('studentLeaveCountInput').value = 0;
    document.getElementById('studentEmergencyNameInput').value = '';
    document.getElementById('studentEmergencyPhoneInput').value = '';
    document.getElementById('studentRenewalSelect').value = 'renew';
    document.getElementById('studentNotesInput').value = '';
  }

  select.onchange = () => {
    modalSelectedLeaveDates = new Set();
    renderStudentLeaveDatesPicker();
  };

  toggleLeaveInputState();
  renderStudentLeaveDatesPicker();
  document.getElementById('studentModal').classList.remove('hidden');
}

function closeStudentModal() {
  document.getElementById('studentModal').classList.add('hidden');
}

function toggleLeaveInputState() {
  const type = document.getElementById('studentPaymentTypeSelect').value;
  const input = document.getElementById('studentLeaveCountInput');
  input.disabled = type !== 'monthly';
  if (type !== 'monthly') input.value = 0;
}

function saveStudentForm(e) {
  e.preventDefault();
  const id = document.getElementById('studentEditId').value;
  const selectedClass = classes.find(c => c.id === document.getElementById('studentClassSelect').value);
  const ownerUid = selectedClass?.ownerUid || (currentUser ? currentUser.uid : '');

  const rawAge = document.getElementById('studentAgeInput').value.trim();
  const numAge = rawAge === '' ? null : Number(rawAge);
  const parsedAge = numAge !== null && Number.isFinite(numAge) && numAge > 0
    ? Math.max(1, Math.min(120, Math.round(numAge)))
    : null;

  const payload = {
    name: document.getElementById('studentNameInput').value.trim(),
    age: parsedAge,
    classId: document.getElementById('studentClassSelect').value,
    ownerUid,
    paymentType: document.getElementById('studentPaymentTypeSelect').value,
    paid: document.getElementById('studentPaidSelect').value === 'paid',
    leaveCount: Math.max(0, Number(document.getElementById('studentLeaveCountInput').value) || 0),
    emergencyName: document.getElementById('studentEmergencyNameInput').value.trim(),
    emergencyPhone: document.getElementById('studentEmergencyPhoneInput').value.trim(),
    renewal: document.getElementById('studentRenewalSelect').value,
    notes: document.getElementById('studentNotesInput').value.trim()
  };
  if (!payload.name) return;

  const targetStudentId = id || uid('stu');

  if (id) {
    const idx = students.findIndex(s => s.id === id);
    if (idx >= 0) students[idx] = { ...students[idx], ...payload };
    showToast('已更新學員資料');
  } else {
    students.push({ id: targetStudentId, ...payload });
    showToast('已新增學員');
  }

  const clsId = payload.classId;
  if (clsId) {
    attendanceRecords[clsId] = attendanceRecords[clsId] || {};
    const cls = classes.find(c => c.id === clsId);
    const clsDates = (cls && cls.dates) || [];

    clsDates.forEach(ds => {
      attendanceRecords[clsId][ds] = attendanceRecords[clsId][ds] || {};
      if (modalSelectedLeaveDates.has(ds)) {
        attendanceRecords[clsId][ds][targetStudentId] = 'leave';
      } else if (attendanceRecords[clsId][ds][targetStudentId] === 'leave') {
        delete attendanceRecords[clsId][ds][targetStudentId];
      }
    });

    if (autoSyncLeave) {
      recalculateMonthlyLeavesForClass(clsId);
    }
  }

  saveData();
  closeStudentModal();
  renderKPIs();
  renderRoster();
  renderAttendance();
  renderClassList();
}

function deleteStudent(studentId) {
  const stu = students.find(s => s.id === studentId);
  openConfirmModal(
    '刪除學員',
    `確定要刪除「${stu?.name || ''}」嗎？`,
    [
      { label: '取消', className: 'px-4 py-2 rounded-xl text-sm font-semibold text-slate-600 hover:bg-slate-100' },
      {
        label: '確定刪除',
        className: 'px-4 py-2 rounded-xl text-sm font-bold bg-rose-600 text-white',
        onClick: () => {
          students = students.filter(s => s.id !== studentId);
          saveData();
          renderKPIs();
          renderRoster();
          renderAttendance();
          renderClassList();
          showToast('已刪除學員', 'info');
        }
      }
    ]
  );
}

// ==================== CSV 匯出（含 UTF-8 BOM） ====================
function exportCSV() {
  const cls = getActiveClass();
  const dates = (cls && cls.dates) || [];
  const classStudents = cls ? students.filter(s => s.classId === cls.id) : students;
  const records = (cls && attendanceRecords[cls.id]) || attendanceRecords['__general__'] || {};

  const renewalLabel = { renew: '續上', pending: '待確認', stop: '不續上' };
  const statusLabel = { present: '出席', leave: '請假', absent: '缺席' };

  const headers = [
    ...(isOwner ? ['管理教練'] : []),
    '班別',
    '姓名',
    '年齡',
    '繳費方式',
    '繳費狀態',
    '月繳請假次數',
    '緊急聯絡人',
    '緊急聯絡電話',
    '下個月是否續上',
    '備註',
    ...dates.map(d => `點名_${d}`)
  ];

  const rows = classStudents.map(stu => {
    const dayCells = dates.map(d => statusLabel[(records[d] && records[d][stu.id]) || ''] || '');
    const ageVal = getStudentAgeValue(stu);
    return [
      ...(isOwner ? [getCoachLabelByUid(stu.ownerUid || cls?.ownerUid)] : []),
      cls?.name || '未分班',
      stu.name,
      ageVal !== null ? ageVal : '',
      stu.paymentType === 'monthly' ? '月繳' : '單次上課',
      stu.paid ? '已繳費' : '未繳費',
      stu.paymentType === 'monthly' ? (stu.leaveCount || 0) : 0,
      stu.emergencyName || '',
      stu.emergencyPhone || '',
      renewalLabel[stu.renewal] || '待確認',
      stu.notes || '',
      ...dayCells
    ];
  });

  const csvContent = [headers, ...rows]
    .map(r => r.map(v => `"${String(v).replace(/"/g, '""')}"`).join(','))
    .join('\r\n');

  const blob = new Blob(['\uFEFF' + csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${cls?.name || '全體學員'}_點名與學員名冊.csv`;
  a.click();
  URL.revokeObjectURL(url);
  showToast('已匯出 CSV 報表');
}

// ==================== 啟動初始化 ====================
window.addEventListener('DOMContentLoaded', async () => {
  showSetupView();
  await initCloudDb();
});

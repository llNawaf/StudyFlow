const { url: SUPABASE_URL, key: SUPABASE_KEY } = window.STUDYFLOW_CONFIG; // config.js

// Read before the client is created: it consumes the hash of a password-reset link.
let passwordRecovery = /type=recovery/.test(window.location.hash);
let linkFailed = /[#&]error_code=/.test(window.location.hash);

const supabaseClient = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY);

const emptyData = () => ({
    settings: null,
    subjects: [], // { id, name, examDate, priority, type }
    chapters: [], // { id, subjectId, name, slides, importance, difficulty, blocksTotal }
    sections: [], // { id, chapterId, blockNumber, sectionName, status: 'pending'|'passed'|'failed', notes, score }
    plan: [],     // { id, sectionId, subjectId, dayOffset, dateStr, reason, type: 'study'|'review' }
    weakPoints: [], // { id, sectionId, prompt }
    warnings: []
});

let currentUser = null;
let appData = emptyData();
let dataLoaded = false;   // false until the cloud copy was read; nothing is written before that
let syncTimeout = null;
let unsaved = false;

// State
let currentFocusSection = null;
let timerInterval = null;
let timeRemaining = 0;
let timerState = 'stopped'; // stopped, running, paused
let blocksCompletedToday = 0;
let totalTimerDuration = 0;
let motivTextInterval = null;
let breakSuggInterval = null;

// Slide Analyzer state
let pendingChapterSections = [];
let analyzerSlideCount = 0;
let currentCourseId = null;

// Initialize
document.addEventListener('DOMContentLoaded', () => {
    if (typeof pdfjsLib !== 'undefined') {
        pdfjsLib.GlobalWorkerOptions.workerSrc =
            'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
    }
    document.getElementById('auth-signin-btn').addEventListener('click', () => navigate('login'));
    document.getElementById('auth-register-btn').addEventListener('click', () => navigate('register'));
    document.addEventListener('visibilitychange', () => { if (document.hidden) flushSync(); });

    // Supabase advises against awaiting its own calls inside this callback, hence the timeout.
    supabaseClient.auth.onAuthStateChange((event, session) => {
        setTimeout(() => handleAuthEvent(event, session), 0);
    });
});

async function handleAuthEvent(event, session) {
    if (event === 'PASSWORD_RECOVERY') passwordRecovery = true;

    if (event === 'SIGNED_OUT' || !session?.user) {
        if (event !== 'SIGNED_OUT' && event !== 'INITIAL_SESSION') return;
        forgetUser();
        if (!linkFailed) {
            navigate('auth-screen');
            return;
        }
        linkFailed = false;
        history.replaceState(null, '', window.location.pathname);
        navigate('forgot-password');
        _showAuthMsg('forgot-error', 'That link is invalid or has expired. Request a new one.', 'error');
        return;
    }

    // Token refreshes and returning to the tab must not move the user off their current screen.
    if (currentUser?.id === session.user.id) {
        currentUser = session.user;
        if (passwordRecovery) navigate('reset-password');
        return;
    }

    currentUser = session.user;
    navigate('loading');
    await loadUserData();
    if (passwordRecovery) navigate('reset-password');
    else navigateToApp();
}

function forgetUser() {
    if (currentUser) localStorage.removeItem(cacheKey());
    clearTimeout(syncTimeout);
    stopTimer();
    stopMotivRotation();
    stopBreakSuggestions();
    currentUser = null;
    currentFocusSection = null;
    appData = emptyData();
    dataLoaded = false;
    unsaved = false;
    document.getElementById('sync-banner').classList.add('hidden');
}

// --- STATE MANAGEMENT ---
// The browser copy is kept per account, so one person never sees or uploads another's data.
function cacheKey() {
    return `studyFlowData:${currentUser.id}`;
}

function saveState() {
    if (!currentUser || !dataLoaded) return;
    localStorage.setItem(cacheKey(), JSON.stringify(appData));
    unsaved = true;
    clearTimeout(syncTimeout);
    syncTimeout = setTimeout(syncToSupabase, 600);
}

async function syncToSupabase() {
    if (!currentUser || !dataLoaded) return false;
    clearTimeout(syncTimeout);
    const sent = JSON.stringify(appData);
    const { error } = await supabaseClient.from('user_study_data').upsert({
        user_id: currentUser.id,
        username: currentUser.user_metadata?.username || currentUser.email?.split('@')[0] || '',
        data: JSON.parse(sent),
        updated_at: new Date().toISOString()
    }, { onConflict: 'user_id' });
    if (error) {
        console.warn('Saving failed:', error.message);
        showSyncBanner('Your latest changes are not saved online yet.', 'Retry', syncToSupabase);
        return false;
    }
    unsaved = sent !== JSON.stringify(appData);
    document.getElementById('sync-banner').classList.add('hidden');
    return true;
}

async function flushSync() {
    return unsaved ? syncToSupabase() : true;
}

function showSyncBanner(message, actionLabel, action) {
    const banner = document.getElementById('sync-banner');
    banner.querySelector('span').textContent = message;
    const button = banner.querySelector('button');
    button.textContent = actionLabel;
    button.onclick = action;
    banner.classList.remove('hidden');
}

async function loadUserData() {
    // Data cached by earlier versions was not tied to an account.
    localStorage.removeItem('studyFlowData');
    localStorage.removeItem('studyFlowWarnings');

    const { data: row, error } = await supabaseClient
        .from('user_study_data')
        .select('data')
        .eq('user_id', currentUser.id)
        .maybeSingle();
    if (!currentUser) return; // signed out while loading

    if (error) {
        console.warn('Loading failed:', error.message);
        // Show the last copy, but never write it over data we could not read.
        dataLoaded = false;
        const cached = localStorage.getItem(cacheKey());
        appData = { ...emptyData(), ...(cached ? JSON.parse(cached) : {}) };
        showSyncBanner('Could not reach the server. Changes are not being saved.', 'Try again', async () => {
            await loadUserData();
            navigateToApp();
        });
        return;
    }

    appData = { ...emptyData(), ...(row?.data || {}) };
    dataLoaded = true;
    localStorage.setItem(cacheKey(), JSON.stringify(appData));
    document.getElementById('sync-banner').classList.add('hidden');
}

function navigateToApp() {
    if (appData.settings && appData.plan.length > 0) navigate('today-plan');
    else if (appData.settings) navigate('subjects');
    else navigate('landing');
}

function setLoginButtonLoading(isLoading) {
    const btn = document.getElementById('login-submit-btn');
    btn.disabled = isLoading;
    btn.innerHTML = isLoading ? '<i class="ph ph-circle-notch spin"></i> Signing in…' : 'Sign In';
}

// --- NAVIGATION ---
const AUTH_SCREENS = ['loading', 'auth-screen', 'login', 'register', 'forgot-password'];
const BARE_SCREENS = [...AUTH_SCREENS, 'reset-password', 'landing', 'setup'];
const NAV_FOR_SCREEN = { 'today-plan': 'today-plan', 'weekly-plan': 'weekly-plan', subjects: 'subjects', chapters: 'subjects', 'weak-points': 'weak-points' };

function navigate(screenId) {
    // Guard: app screens need a signed-in user.
    if (!AUTH_SCREENS.includes(screenId) && !currentUser) screenId = 'auth-screen';

    document.querySelectorAll('.screen').forEach(el => el.classList.toggle('hidden', el.id !== screenId));
    document.getElementById('top-nav').classList.toggle('hidden', BARE_SCREENS.includes(screenId));
    document.querySelectorAll('.nav-btn').forEach(btn => {
        const active = btn.dataset.screen === NAV_FOR_SCREEN[screenId];
        btn.classList.toggle('active', active);
        if (active) btn.setAttribute('aria-current', 'page');
        else btn.removeAttribute('aria-current');
    });
    window.scrollTo(0, 0);

    if (screenId === 'subjects') renderSubjects();
    if (screenId === 'chapters') renderChaptersScreen();
    if (screenId === 'weekly-plan') renderWeeklyPlan();
    if (screenId === 'today-plan') renderTodayPlan();
    if (screenId === 'weak-points') renderWeakPoints();
}

function showModal(id) { document.getElementById(id).classList.remove('hidden'); }
function hideModal(id) { document.getElementById(id).classList.add('hidden'); }

// --- SETUP ---
function handleSetup(e) {
    e.preventDefault();
    const days = parseInt(document.getElementById('plan-days').value);
    const hours = parseInt(document.getElementById('daily-hours').value);
    const focusBlock = document.querySelector('input[name="focus-block"]:checked').value;
    const targetMode = document.querySelector('input[name="target-mode"]:checked').value;

    appData.settings = { days, hours, focusBlock, targetMode };
    saveState();
    navigate('subjects');
}

// --- SUBJECTS ---
function showAddSubjectModal() {
    document.getElementById('subject-form').reset();
    document.getElementById('edit-subject-id').value = '';
    document.getElementById('subject-modal-title').textContent = 'Add Course';
    document.getElementById('subject-submit-btn').textContent = 'Save Course';
    showModal('subject-modal');
}

function showEditSubjectModal(id) {
    const sub = appData.subjects.find(s => s.id === id);
    if (!sub) return;
    document.getElementById('edit-subject-id').value = id;
    document.getElementById('subject-name').value = sub.name;
    document.getElementById('exam-date').value = sub.examDate;
    document.getElementById('subject-priority').value = sub.priority;
    document.getElementById('subject-type').value = sub.type;
    document.getElementById('subject-modal-title').textContent = 'Edit Course';
    document.getElementById('subject-submit-btn').textContent = 'Update Course';
    showModal('subject-modal');
}

function handleSaveSubject(e) {
    e.preventDefault();
    const editId = document.getElementById('edit-subject-id').value;

    if (editId) {
        const sub = appData.subjects.find(s => s.id === editId);
        if (sub) {
            sub.name = document.getElementById('subject-name').value;
            sub.examDate = document.getElementById('exam-date').value;
            sub.priority = parseInt(document.getElementById('subject-priority').value);
            sub.type = document.getElementById('subject-type').value;
        }
        saveState();
        hideModal('subject-modal');
        renderSubjects();
        if (appData.plan.length > 0) autoRegenerate();
    } else {
        const newSubject = {
            id: 'subj_' + Date.now(),
            name: document.getElementById('subject-name').value,
            examDate: document.getElementById('exam-date').value,
            priority: parseInt(document.getElementById('subject-priority').value),
            type: document.getElementById('subject-type').value
        };
        appData.subjects.push(newSubject);
        saveState();
        hideModal('subject-modal');
        renderSubjects();
    }
}

function deleteSubject(id) {
    if (!confirm('Are you sure you want to delete this subject? All related chapters and tasks will also be removed.')) return;

    const chapIds = appData.chapters.filter(c => c.subjectId === id).map(c => c.id);
    const sectionIds = new Set(appData.sections.filter(s => chapIds.includes(s.chapterId)).map(s => s.id));

    appData.weakPoints = appData.weakPoints.filter(wp => !sectionIds.has(wp.sectionId));
    appData.sections   = appData.sections.filter(s => !sectionIds.has(s.id));
    appData.plan       = appData.plan.filter(t => t.subjectId !== id);
    appData.chapters   = appData.chapters.filter(c => c.subjectId !== id);
    appData.subjects   = appData.subjects.filter(s => s.id !== id);

    saveState();
    renderSubjects();
    if (appData.subjects.length > 0 && appData.chapters.length > 0) {
        autoRegenerate();
    }
}

function renderSubjects() {
    const list = document.getElementById('subjects-list');
    list.innerHTML = '';

    const hasCourses = appData.subjects.length > 0;
    const hasChapters = appData.chapters.length > 0;
    document.getElementById('btn-generate-plan').style.display =
        (hasCourses && hasChapters) ? 'block' : 'none';

    if (!hasCourses) {
        list.innerHTML = `
            <div class="empty-state">
                <i class="ph ph-graduation-cap"></i>
                <p>No courses yet.</p>
                <p class="text-muted">Click <strong>Add Course</strong> to get started.</p>
            </div>`;
        return;
    }

    appData.subjects.forEach(sub => {
        const chapters     = appData.chapters.filter(c => c.subjectId === sub.id);
        const totalSlides  = chapters.reduce((s, c) => s + (c.slides || 0), 0);
        const totalSections = chapters.reduce((s, c) => s + c.blocksTotal, 0);

        // Exam date formatting + urgency
        const examDate   = new Date(sub.examDate + 'T00:00:00');
        const examStr    = examDate.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
        const diffDays   = Planner.daysBetween(Planner.dateKey(), sub.examDate);
        const urgencyClass = diffDays <= 3 ? 'urgent' : diffDays <= 7 ? 'review' : '';
        const urgencyTag   = diffDays > 0
            ? `<span class="badge ${urgencyClass}">${diffDays}d left</span>`
            : `<span class="badge urgent">Exam passed</span>`;

        // Chapters HTML (inside card)
        const chapItemsHtml = chapters.map(chap => {
            const secCount = appData.sections.filter(s => s.chapterId === chap.id).length;
            return `
            <div class="chapter-row">
                <div class="chapter-row-info">
                    <span class="chapter-row-name">${_esc(chap.name)}</span>
                    <span class="chapter-row-meta">${chap.slides} slides · ${secCount} sections · Imp ${chap.importance} · Diff ${chap.difficulty}</span>
                </div>
                <div class="item-actions">
                    <button class="icon-btn" title="Edit" onclick="showEditChapterModal('${chap.id}')"><i class="ph ph-pencil-simple"></i></button>
                    <button class="icon-btn icon-btn-danger" title="Delete" onclick="deleteChapter('${chap.id}')"><i class="ph ph-trash"></i></button>
                </div>
            </div>`;
        }).join('');

        const div = document.createElement('div');
        div.className = 'course-card';
        div.innerHTML = `
            <div class="course-card-header">
                <div class="course-card-title">
                    <h3>${_esc(sub.name)}</h3>
                    <div class="course-card-meta">
                        <i class="ph ph-calendar-blank"></i> ${examStr}
                        ${urgencyTag}
                        <span class="badge">Priority ${sub.priority}/10</span>
                    </div>
                </div>
                <div class="item-actions">
                    <button class="icon-btn" title="Edit course" onclick="showEditSubjectModal('${sub.id}')"><i class="ph ph-pencil-simple"></i></button>
                    <button class="icon-btn icon-btn-danger" title="Delete course" onclick="deleteSubject('${sub.id}')"><i class="ph ph-trash"></i></button>
                </div>
            </div>

            <div class="course-stats-row">
                <div class="course-stat"><strong>${chapters.length}</strong> chapter${chapters.length !== 1 ? 's' : ''}</div>
                <div class="course-stat-divider"></div>
                <div class="course-stat"><strong>${totalSlides}</strong> slides</div>
                <div class="course-stat-divider"></div>
                <div class="course-stat"><strong>${totalSections}</strong> sections</div>
            </div>

            ${chapters.length > 0 ? `
            <div class="chapter-rows">
                ${chapItemsHtml}
            </div>` : `
            <p class="no-chapters-hint">No chapters yet — add the first one below.</p>`}

            <button class="add-chapter-btn" onclick="openAddChapterModal('${sub.id}')">
                <i class="ph ph-plus"></i> Add Chapter
            </button>
        `;
        list.appendChild(div);
    });
}

// --- CHAPTERS ---
function renderChaptersScreen() {
    const select = document.getElementById('chapter-subject-select');
    select.innerHTML = '';
    appData.subjects.forEach(sub => {
        const opt = document.createElement('option');
        opt.value = sub.id;
        opt.textContent = sub.name;
        select.appendChild(opt);
    });
    renderChapterList();
}

// --- CHAPTER ADD MODAL (Smart Slide Analyzer) ---

function openAddChapterModal(courseId) {
    currentCourseId = courseId;
    pendingChapterSections = [];
    analyzerSlideCount = 0;

    // Reset form fields
    document.getElementById('new-chap-name').value = '';
    document.getElementById('new-chap-slides').value = '';
    document.getElementById('new-chap-slides-manual').value = '';
    document.getElementById('new-chap-importance').value = '5';
    document.getElementById('new-chap-difficulty').value = '5';
    document.getElementById('chapter-file-input').value = '';

    // Reset UI state
    document.getElementById('chapter-analysis').classList.add('hidden');
    document.getElementById('slide-count-row').classList.add('hidden');
    document.getElementById('manual-slide-fallback').classList.add('hidden');
    document.getElementById('confirm-add-chapter-btn').disabled = true;

    _resetDropZone();
    _setupFileDragDrop();
    showModal('chapter-add-modal');
    setTimeout(() => document.getElementById('new-chap-name').focus(), 80);
}

function closeAddChapterModal() {
    hideModal('chapter-add-modal');
}

function _resetDropZone() {
    const zone  = document.getElementById('file-drop-zone');
    const icon  = document.getElementById('file-drop-icon');
    const label = document.getElementById('file-drop-label');
    zone.className = 'file-drop-zone';
    icon.className = 'ph ph-upload-simple file-drop-icon';
    icon.style.color = '';
    label.textContent = 'Drop PDF or PPTX here, or click to browse';
}

function _setupFileDragDrop() {
    const zone = document.getElementById('file-drop-zone');
    if (zone._dragReady) return;
    zone._dragReady = true;
    zone.addEventListener('dragover', e => { e.preventDefault(); zone.classList.add('dragover'); });
    zone.addEventListener('dragleave', e => {
        if (!zone.contains(e.relatedTarget)) zone.classList.remove('dragover');
    });
    zone.addEventListener('drop', e => {
        e.preventDefault();
        zone.classList.remove('dragover');
        const file = e.dataTransfer.files[0];
        if (!file) return;
        _processFile(file);
    });
}

async function handleChapterFileUpload(input) {
    const file = input.files[0];
    if (file) _processFile(file);
}

async function _processFile(file) {
    const zone  = document.getElementById('file-drop-zone');
    const icon  = document.getElementById('file-drop-icon');
    const label = document.getElementById('file-drop-label');
    const lower = file.name.toLowerCase();

    if (!lower.endsWith('.pdf') && !lower.endsWith('.pptx')) {
        zone.className = 'file-drop-zone done-err';
        icon.className = 'ph ph-warning file-drop-icon';
        icon.style.color = 'var(--danger)';
        label.textContent = 'Unsupported file — use PDF or PPTX';
        _showManualFallback();
        return;
    }

    zone.className = 'file-drop-zone loading';
    icon.className = 'ph ph-circle-notch file-drop-icon spin';
    icon.style.color = 'var(--primary-glow)';
    label.textContent = `Analyzing ${file.name}…`;
    document.getElementById('slide-count-row').classList.add('hidden');
    document.getElementById('chapter-analysis').classList.add('hidden');
    document.getElementById('manual-slide-fallback').classList.add('hidden');
    document.getElementById('confirm-add-chapter-btn').disabled = true;

    try {
        let count = 0;
        if (lower.endsWith('.pdf')) {
            count = await _analyzePDF(file);
        } else {
            count = await _analyzePPTX(file);
        }

        zone.className = 'file-drop-zone done-ok';
        icon.className = 'ph ph-check-circle file-drop-icon';
        icon.style.color = 'var(--success)';
        label.textContent = `${file.name} — ${count} slides detected`;

        document.getElementById('new-chap-slides').value = count;
        document.getElementById('slide-count-row').classList.remove('hidden');
        document.getElementById('manual-slide-fallback').classList.add('hidden');
        _updateAnalysisPreview(count);
        document.getElementById('confirm-add-chapter-btn').disabled = false;
    } catch (err) {
        zone.className = 'file-drop-zone done-err';
        icon.className = 'ph ph-warning file-drop-icon';
        icon.style.color = 'var(--danger)';
        label.textContent = 'Could not read file — enter slide count manually';
        _showManualFallback();
    }
}

function _showManualFallback() {
    document.getElementById('slide-count-row').classList.add('hidden');
    document.getElementById('manual-slide-fallback').classList.remove('hidden');
    document.getElementById('manual-slide-fallback').querySelector('input').focus();
}

async function _analyzePDF(file) {
    const buf = await file.arrayBuffer();
    const pdf = await pdfjsLib.getDocument({ data: buf, isEvalSupported: false }).promise;
    return pdf.numPages;
}

async function _analyzePPTX(file) {
    /* global JSZip */
    const zip = await JSZip.loadAsync(file);
    const slides = Object.keys(zip.files).filter(n => /^ppt\/slides\/slide\d+\.xml$/.test(n));
    if (slides.length === 0) throw new Error('no slides found');
    return slides.length;
}

// Called when user edits the detected slide count inline
function onSlideCountInput() {
    const val = parseInt(document.getElementById('new-chap-slides').value);
    if (val > 0) {
        _updateAnalysisPreview(val);
        document.getElementById('confirm-add-chapter-btn').disabled = false;
    } else {
        document.getElementById('chapter-analysis').classList.add('hidden');
        document.getElementById('confirm-add-chapter-btn').disabled = true;
        pendingChapterSections = [];
    }
}

// Called when user types in the manual fallback input
function onManualSlideInput() {
    const val = parseInt(document.getElementById('new-chap-slides-manual').value);
    if (val > 0) {
        document.getElementById('new-chap-slides').value = val;
        _updateAnalysisPreview(val);
        document.getElementById('confirm-add-chapter-btn').disabled = false;
    } else {
        document.getElementById('chapter-analysis').classList.add('hidden');
        document.getElementById('confirm-add-chapter-btn').disabled = true;
        pendingChapterSections = [];
    }
}

function _updateAnalysisPreview(slideCount) {
    analyzerSlideCount = slideCount;
    pendingChapterSections = _generateSections(slideCount);

    document.getElementById('stat-slides').textContent = slideCount;
    document.getElementById('stat-blocks').textContent = pendingChapterSections.length;
    _renderSectionsPreview(pendingChapterSections);
    document.getElementById('chapter-analysis').classList.remove('hidden');
}

function _generateSections(totalSlides) {
    return Planner.splitIntoSections(totalSlides);
}

function _renderSectionsPreview(sections) {
    const container = document.getElementById('sections-preview');
    container.innerHTML = '';
    sections.forEach((sec, i) => {
        const div = document.createElement('div');
        div.className = 'section-preview-item';
        div.innerHTML = `
            <span class="section-num">${i + 1}</span>
            <input class="section-name-input" type="text" value="${_esc(sec.sectionName)}"
                   oninput="pendingChapterSections[${i}].sectionName = this.value"
                   placeholder="Section name">
            <span class="section-range-tag">Slides ${sec.slideStart}–${sec.slideEnd}</span>
        `;
        container.appendChild(div);
    });
}

function _esc(str) {
    return String(str).replace(/&/g,'&amp;').replace(/"/g,'&quot;').replace(/</g,'&lt;');
}

function confirmAddChapter() {
    const name = document.getElementById('new-chap-name').value.trim();
    if (!name) { document.getElementById('new-chap-name').focus(); return; }

    const subjectId = currentCourseId;
    if (!subjectId) { showToast('Open a course first.', 'error'); return; }

    const rawSlides  = parseInt(document.getElementById('new-chap-slides').value) || 0;
    const importance = parseInt(document.getElementById('new-chap-importance').value) || 5;
    const difficulty = parseInt(document.getElementById('new-chap-difficulty').value) || 5;

    // Determine sections to save
    let sectionsToSave = pendingChapterSections;
    if (sectionsToSave.length === 0) {
        // No analysis — generate from manual slide count or use 1 default block
        if (rawSlides > 0) {
            sectionsToSave = _generateSections(rawSlides);
        } else {
            sectionsToSave = [{ blockNumber: 1, sectionName: 'Block 1', slideStart: 1, slideEnd: 17 }];
        }
    }

    const finalSlides = rawSlides || sectionsToSave.length * 17;

    const newChapter = {
        id: 'chap_' + Date.now(),
        subjectId,
        name,
        slides: finalSlides,
        importance,
        difficulty,
        blocksTotal: sectionsToSave.length
    };
    appData.chapters.push(newChapter);

    sectionsToSave.forEach((sec, i) => {
        appData.sections.push({
            id: newChapter.id + '_sec_' + (i + 1),
            chapterId: newChapter.id,
            blockNumber: i + 1,
            sectionName: sec.sectionName || `Block ${i + 1}`,
            slideStart: sec.slideStart || null,
            slideEnd: sec.slideEnd || null,
            status: 'pending',
            notes: null,
            score: 0
        });
    });

    saveState();
    closeAddChapterModal();
    renderSubjects();
    autoRegenerate();
}

function renderChapterList() {
    const list = document.getElementById('chapters-list');
    list.innerHTML = '';
    const subjectId = document.getElementById('chapter-subject-select').value;
    const chapters = appData.chapters.filter(c => c.subjectId === subjectId);

    chapters.forEach(chap => {
        const div = document.createElement('div');
        div.className = 'list-item';
        const chapSections = appData.sections.filter(s => s.chapterId === chap.id);
        const hasNames = chapSections.some(s => s.sectionName && s.sectionName !== `Block ${s.blockNumber}`);
        const sectionPreview = hasNames
            ? chapSections.slice(0, 3).map(s => s.sectionName).join(', ') + (chapSections.length > 3 ? '…' : '')
            : '';

        div.innerHTML = `
            <div class="list-item-content">
                <h4>${_esc(chap.name)}</h4>
                <div class="list-item-meta">
                    <span>${chap.blocksTotal} block${chap.blocksTotal !== 1 ? 's' : ''}</span>
                    <span>${chap.slides} slides</span>
                    <span>Imp: ${chap.importance}</span>
                    <span>Diff: ${chap.difficulty}</span>
                </div>
                ${sectionPreview ? `<div class="list-item-meta" style="margin-top:0.2rem;font-style:italic">${sectionPreview}</div>` : ''}
            </div>
            <div class="item-actions">
                <button class="icon-btn" title="Edit chapter" onclick="showEditChapterModal('${chap.id}')"><i class="ph ph-pencil-simple"></i></button>
                <button class="icon-btn icon-btn-danger" title="Delete chapter" onclick="deleteChapter('${chap.id}')"><i class="ph ph-trash"></i></button>
            </div>
        `;
        list.appendChild(div);
    });
}

function deleteChapter(id) {
    if (!confirm('Delete this chapter and all its study blocks?')) return;
    const sectionIds = new Set(appData.sections.filter(s => s.chapterId === id).map(s => s.id));
    appData.weakPoints = appData.weakPoints.filter(wp => !sectionIds.has(wp.sectionId));
    appData.plan       = appData.plan.filter(t => !t.sectionId || !sectionIds.has(t.sectionId));
    appData.sections   = appData.sections.filter(s => s.chapterId !== id);
    appData.chapters   = appData.chapters.filter(c => c.id !== id);
    saveState();
    renderSubjects();
    autoRegenerate();
}

function showEditChapterModal(id) {
    const chap = appData.chapters.find(c => c.id === id);
    if (!chap) return;
    document.getElementById('edit-chapter-id').value = id;
    document.getElementById('edit-chapter-name').value = chap.name;
    document.getElementById('edit-chapter-slides').value = chap.slides;
    document.getElementById('edit-chapter-importance').value = chap.importance;
    document.getElementById('edit-chapter-difficulty').value = chap.difficulty;
    showModal('chapter-modal');
}

function handleEditChapter(e) {
    e.preventDefault();
    const id = document.getElementById('edit-chapter-id').value;
    const chap = appData.chapters.find(c => c.id === id);
    if (!chap) return;

    const newSlides = parseInt(document.getElementById('edit-chapter-slides').value) || chap.slides;
    const newSectionDefs = newSlides > 0 ? _generateSections(newSlides) : [{ blockNumber: 1, sectionName: 'Section 1', slideStart: 1, slideEnd: newSlides || 1 }];

    chap.name       = document.getElementById('edit-chapter-name').value;
    chap.slides     = newSlides;
    chap.importance = parseInt(document.getElementById('edit-chapter-importance').value);
    chap.difficulty = parseInt(document.getElementById('edit-chapter-difficulty').value);
    chap.blocksTotal = newSectionDefs.length;

    // Remove old sections (cascade plan + weakPoints)
    const oldSectionIds = new Set(appData.sections.filter(s => s.chapterId === chap.id).map(s => s.id));
    appData.weakPoints = appData.weakPoints.filter(wp => !oldSectionIds.has(wp.sectionId));
    appData.plan       = appData.plan.filter(t => !oldSectionIds.has(t.sectionId));
    appData.sections   = appData.sections.filter(s => s.chapterId !== chap.id);

    // Re-create sections from new slide count
    newSectionDefs.forEach((sec, i) => {
        appData.sections.push({
            id: chap.id + '_sec_' + (i + 1),
            chapterId: chap.id,
            blockNumber: i + 1,
            sectionName: sec.sectionName,
            slideStart: sec.slideStart,
            slideEnd: sec.slideEnd,
            status: 'pending',
            notes: null,
            score: 0
        });
    });

    saveState();
    hideModal('chapter-modal');
    renderSubjects();
    autoRegenerate();
}

// --- PLANNER (rules live in planner.js) ---
function generatePlan(noNavigate = false) {
    if (appData.subjects.length === 0 || appData.chapters.length === 0) {
        if (!noNavigate) showToast('Add a course and a chapter first.', 'error');
        return;
    }
    const { plan, warnings } = Planner.buildPlan(appData);
    appData.plan = plan;
    appData.warnings = warnings;
    saveState();
    if (!noNavigate) navigate('weekly-plan');
}

// Toast helper
let _toastTimer = null;
function showToast(msg, type = 'success', durationMs = 2800) {
    const el = document.getElementById('toast');
    if (!el) return;
    clearTimeout(_toastTimer);
    el.textContent = msg;
    el.className = `toast toast-${type}`;
    _toastTimer = setTimeout(() => { el.className = 'toast hidden'; }, durationMs);
}

// Regenerate button on weekly-plan screen
function triggerRegenerate() {
    const btn = document.getElementById('btn-regenerate');

    if (appData.subjects.length === 0) {
        showToast('Add at least one course first.', 'error');
        return;
    }
    if (appData.chapters.length === 0) {
        showToast('Add chapters to your courses first.', 'error');
        return;
    }

    if (btn) {
        btn.disabled = true;
        btn.innerHTML = '<i class="ph ph-circle-notch spin"></i> Regenerating…';
    }

    // Small delay so the button state is visible before the sync work
    setTimeout(() => {
        generatePlan(true);
        renderWeeklyPlan();
        if (btn) {
            btn.disabled = false;
            btn.innerHTML = '<i class="ph ph-arrows-clockwise"></i> Regenerate';
        }
        const total = appData.plan.length;
        showToast(`Plan updated — ${total} block${total !== 1 ? 's' : ''} scheduled.`, 'success');
    }, 50);
}

// Regenerate plan silently, stay on current screen
function autoRegenerate() {
    if (appData.subjects.length === 0 || appData.chapters.length === 0) {
        appData.plan = [];
        appData.warnings = [];
        saveState();
        return;
    }
    const activeId = [...document.querySelectorAll('.screen')].find(s => !s.classList.contains('hidden'))?.id;
    generatePlan(true);
    if (activeId) navigate(activeId);
}

// --- WEEKLY PLAN ---
const shortDate = key => new Date(key + 'T00:00:00').toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
const sectionLabel = sec => sec.sectionName || `Block ${sec.blockNumber}`;

function taskParts(task) {
    const sub = appData.subjects.find(s => s.id === task.subjectId);
    const sec = task.sectionId && appData.sections.find(s => s.id === task.sectionId);
    const chap = sec && appData.chapters.find(c => c.id === sec.chapterId);
    return { sub, sec, chap };
}

function renderWeeklyPlan() {
    document.getElementById('plan-warnings').innerHTML =
        (appData.warnings || []).map(w => `<div class="plan-warning">${_esc(w)}</div>`).join('');

    const today = Planner.dateKey();
    const days = appData.settings?.days || 7;
    const cards = [];
    for (let i = 0; i < days; i++) {
        const key = Planner.addDays(today, i);
        const tasks = appData.plan.filter(t => t.dateStr === key).map(t => {
            const { sub, sec, chap } = taskParts(t);
            if (!sub || (t.type === 'study' && !chap)) return '';
            if (t.type === 'review') {
                return `<div class="task-card review-task">
                    <div class="task-title"><span class="badge review">Review</span> ${_esc(sub.name)}</div>
                    <span class="task-reason">${_esc(t.reason)}</span>
                </div>`;
            }
            const badge = sec.status === 'passed' ? '<span class="badge success">Done</span>'
                : sec.status === 'failed' ? '<span class="badge urgent">Weak</span>' : '';
            return `<div class="task-card">
                <div class="task-title">${badge} ${_esc(chap.name)} — ${_esc(sectionLabel(sec))}</div>
                <span class="task-reason">${_esc(t.reason)}</span>
            </div>`;
        }).join('');
        cards.push(`
            <div class="day-card">
                <div class="day-header">
                    <h3>${i === 0 ? 'Today' : i === 1 ? 'Tomorrow' : `Day ${i + 1}`}</h3>
                    <span class="text-muted text-sm">${shortDate(key)}</span>
                </div>
                <div class="day-tasks">${tasks || '<span class="text-muted text-sm">Nothing planned.</span>'}</div>
            </div>`);
    }
    document.getElementById('weekly-schedule').innerHTML = cards.join('');
}

// --- TODAY PLAN ---
function renderTodayPlan() {
    const today = Planner.dateKey();
    document.getElementById('today-date-badge').textContent = shortDate(today);
    if (Planner.carryOver(appData, today)) saveState();

    const tasks = appData.plan.filter(t => t.dateStr === today);
    let done = 0;
    let studyCount = 0;

    const rows = tasks.map(t => {
        const { sub, sec, chap } = taskParts(t);
        if (!sub || (t.type === 'study' && !chap)) return '';
        if (t.type === 'review') {
            return `<div class="list-item">
                <div class="list-item-content">
                    <h4><span class="badge review">Review Day</span> ${_esc(sub.name)}</h4>
                    <div class="list-item-meta">${_esc(t.reason)}</div>
                </div>
                <button class="btn-secondary" onclick="openGlobalPrompt('reviewday', '${sub.id}')">Prompts</button>
            </div>`;
        }
        studyCount++;
        let button = `<button class="btn-primary" onclick="startFocus('${sec.id}')"><i class="ph ph-play"></i> Start</button>`;
        if (sec.status === 'passed') {
            done++;
            button = '<button class="btn-success disabled" disabled><i class="ph ph-check"></i> Done</button>';
        } else if (sec.status === 'failed') {
            button = `<button class="btn-secondary" onclick="reviewWeakPoint('${sec.id}')">Review Weakness</button>`;
        }
        return `<div class="list-item">
            <div class="list-item-content">
                <h4>${_esc(chap.name)} <span class="text-muted" style="font-weight:400">— ${_esc(sectionLabel(sec))}</span></h4>
                <div class="list-item-meta">
                    <span class="badge">${_esc(sub.name)}</span>
                    ${sec.slideStart ? `<span>Slides ${sec.slideStart}–${sec.slideEnd}</span>` : ''}
                </div>
            </div>
            ${button}
        </div>`;
    }).join('');

    document.getElementById('today-tasks').innerHTML = rows || `
        <div class="empty-state">
            <i class="ph ph-coffee"></i>
            <p>Nothing planned for today.</p>
            <button class="btn-secondary" onclick="navigate('subjects')">Go to courses</button>
        </div>`;

    const percent = studyCount ? Math.round((done / studyCount) * 100) : 0;
    document.getElementById('today-progress-fill').style.width = `${percent}%`;
    document.getElementById('today-progress-text').textContent = `${done} of ${studyCount} done`;
}

// --- FOCUS TIMER ---
let timerEndsAt = 0;

const focusSeconds = () => parseInt(appData.settings.focusBlock.split('-')[0], 10) * 60;
const breakSeconds = () => parseInt(appData.settings.focusBlock.split('-')[1], 10) * 60;

function setPhase(phase) {
    const isBreak = phase === 'BREAK';
    const label = document.getElementById('focus-mode-label');
    label.textContent = phase;
    label.style.color = isBreak ? 'var(--success)' : '';
    timeRemaining = isBreak ? breakSeconds() : focusSeconds();
    totalTimerDuration = timeRemaining;
    document.getElementById('motivational-text').classList.toggle('hidden', isBreak);
    document.getElementById('break-suggestions').classList.toggle('hidden', !isBreak);
    updateTimerDisplay();
}

function stopTimer() {
    clearInterval(timerInterval);
    timerState = 'stopped';
    const button = document.getElementById('btn-timer-start');
    if (button) button.textContent = 'Start';
    document.getElementById('timer-ring-wrapper')?.classList.remove('running');
}

function startFocus(sectionId) {
    // Returning to a block that is already running keeps its time.
    if (sectionId === currentFocusSection && timerState !== 'stopped') {
        navigate('focus');
        return;
    }
    const section = appData.sections.find(s => s.id === sectionId);
    const chapter = appData.chapters.find(c => c.id === section.chapterId);
    stopTimer();
    stopBreakSuggestions();
    currentFocusSection = sectionId;
    document.getElementById('focus-task-title').textContent = `${chapter.name}: ${sectionLabel(section)}`;

    const quotes = appData.settings.targetMode === 'aplus' ? APLUS_QUOTES : FOCUS_QUOTES;
    document.getElementById('motivational-text').textContent = quotes[Math.floor(Math.random() * quotes.length)];

    navigate('focus');
    initTimerRing();
    setPhase('FOCUS');
    startMotivRotation(quotes);
}

function updateTimerDisplay() {
    const m = Math.floor(timeRemaining / 60);
    const s = timeRemaining % 60;
    document.getElementById('timer-display').textContent = `${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
    updateTimerRing();
}

function toggleTimer() {
    const button = document.getElementById('btn-timer-start');
    if (timerState === 'running') {
        clearInterval(timerInterval);
        timeRemaining = Math.max(0, Math.round((timerEndsAt - Date.now()) / 1000));
        timerState = 'paused';
        button.textContent = 'Resume';
        document.getElementById('timer-ring-wrapper').classList.remove('running');
        return;
    }
    // Background tabs throttle intervals, so the remaining time comes from the clock.
    timerEndsAt = Date.now() + timeRemaining * 1000;
    timerState = 'running';
    button.textContent = 'Pause';
    document.getElementById('timer-ring-wrapper').classList.add('running');
    timerInterval = setInterval(() => {
        timeRemaining = Math.max(0, Math.round((timerEndsAt - Date.now()) / 1000));
        updateTimerDisplay();
        if (timeRemaining === 0) handleTimerComplete();
    }, 250);
}

function resetTimer() {
    stopTimer();
    setPhase(document.getElementById('focus-mode-label').textContent);
}

function handleTimerComplete() {
    stopTimer();
    if (document.getElementById('focus-mode-label').textContent === 'FOCUS') {
        stopMotivRotation();
        setPhase('BREAK');
        startBreakSuggestions();
        showToast('Focus block finished. Take your break.');
    } else {
        finishBlock();
    }
}

function finishBlock() {
    stopTimer();
    stopMotivRotation();
    stopBreakSuggestions();
    openNotesQuiz();
}

// --- NOTES & QUIZ ---
function openNotesQuiz() {
    const sec = appData.sections.find(s => s.id === currentFocusSection);
    const chap = appData.chapters.find(c => c.id === sec.chapterId);
    const sub = appData.subjects.find(s => s.id === chap.subjectId);

    // Generate Quiz Prompt
    let prompt = `You are testing a university student.
Course: ${sub.name}
Chapter: ${chap.name}
Section: ${sectionLabel(sec)}${sec.slideStart ? ` (slides ${sec.slideStart}–${sec.slideEnd})` : ''}

Rules:
- Ask 5 MCQ questions one by one. Wait for answers. No answers shown immediately.
- Then 5 short-answer questions one by one.
- Do not judge English.
- After finishing: Give score, Show weak concepts only, Explain only weak points.`;

    if(appData.settings.targetMode === 'aplus') {
        prompt += "\n- Ensure questions are high-difficulty and test deep conceptual understanding.";
    }

    document.getElementById('prompt-quiz-text').textContent = prompt;
    
    // Clear inputs
    document.getElementById('note-understood').value = '';
    document.getElementById('note-confused').value = '';
    document.getElementById('note-keypoints').value = '';
    document.getElementById('note-mistakes').value = '';
    document.getElementById('quiz-score').value = '';

    navigate('notes-quiz');
}

function saveSectionReview() {
    const score = Planner.parseScore(document.getElementById('quiz-score').value);
    if (score === null) {
        showToast('Enter your quiz score as a whole number from 0 to 100.', 'error');
        document.getElementById('quiz-score').focus();
        return;
    }
    const notes = {
        understood: document.getElementById('note-understood').value,
        confused: document.getElementById('note-confused').value,
        keypoints: document.getElementById('note-keypoints').value,
        mistakes: document.getElementById('note-mistakes').value,
    };
    const passed = Planner.recordReview(appData, currentFocusSection, score, notes);
    saveState();
    navigate('today-plan');

    if (!passed) {
        showToast('Saved. This section is now on your Review list.', 'error');
        return;
    }
    blocksCompletedToday++;
    showToast(blocksCompletedToday >= 3 ? `${blocksCompletedToday} blocks done today. Consider a longer break.` : 'Section passed.');
}

// --- WEAK POINTS & REVIEW ---
function renderWeakPoints() {
    const rows = appData.weakPoints.map(wp => {
        const sec = appData.sections.find(s => s.id === wp.sectionId);
        const chap = sec && appData.chapters.find(c => c.id === sec.chapterId);
        if (!chap) return '';
        return `<div class="list-item">
            <div class="list-item-content">
                <h4>${_esc(chap.name)} — ${_esc(sectionLabel(sec))}</h4>
                <div class="list-item-meta">Last score: ${Number(sec.score)}%</div>
            </div>
            <div class="list-item-actions">
                <button class="btn-secondary small" onclick="viewDiagnosticPrompt('${wp.id}')">Diagnostic AI</button>
                <button class="btn-primary small" onclick="startFocus('${sec.id}')">Retake</button>
            </div>
        </div>`;
    }).join('');

    document.getElementById('weak-points-list').innerHTML = rows ||
        '<div class="empty-state"><i class="ph ph-check-circle"></i><p>No weak points.</p></div>';
    document.getElementById('diagnostic-card').classList.toggle('hidden', !rows);
    document.getElementById('prompt-diagnostic-text').textContent = 'Choose a topic below to see its diagnostic prompt.';
}

function viewDiagnosticPrompt(wpId) {
    const wp = appData.weakPoints.find(w => w.id === wpId);
    if (!wp) return;
    document.getElementById('prompt-diagnostic-text').textContent = wp.prompt;
    window.scrollTo({ top: 0, behavior: 'smooth' });
}

function reviewWeakPoint(sectionId) {
    navigate('weak-points');
    const wp = appData.weakPoints.find(w => w.sectionId === sectionId);
    if (wp) viewDiagnosticPrompt(wp.id);
}

// --- GLOBAL PROMPTS ---
let currentGlobalPromptSub = null;
function openGlobalPrompt(type, subjectId) {
    currentGlobalPromptSub = subjectId;
    showModal('prompts-modal');
    switchPromptTab(type);
}

function switchPromptTab(type) {
    document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
    
    let text = "";
    if(type === 'warmup') {
        document.querySelectorAll('.tab')[0].classList.add('active');
        text = "Review yesterday's topics and my weak points with 5 quick warm-up questions. Do not show answers until I reply.";
    } else if (type === 'reviewday') {
        document.querySelectorAll('.tab')[1].classList.add('active');
        const sub = appData.subjects.find(s => s.id === currentGlobalPromptSub);
        text = `Today is final revision before the exam for ${sub ? sub.name : 'my subject'}. Ask me high-yield, comprehensive questions spanning all chapters. Test my conceptual understanding and problem-solving. Provide feedback after each answer.`;
    }
    
    document.getElementById('global-prompt-text').textContent = text;
}

// --- AUTH ---
// Navigation after signing in or out is handled by handleAuthEvent.
async function handleLogin(event) {
    event.preventDefault();
    setLoginButtonLoading(true);
    _clearAuthMsg('login-error');
    const { error } = await supabaseClient.auth.signInWithPassword({
        email: document.getElementById('login-email').value.trim(),
        password: document.getElementById('login-password').value
    });
    setLoginButtonLoading(false);
    if (error) _showAuthMsg('login-error', error.message, 'error');
    else event.target.reset();
}

async function handleRegister(e) {
    e.preventDefault();
    const btn = document.getElementById('reg-submit-btn');
    btn.disabled = true;
    btn.innerHTML = '<i class="ph ph-circle-notch spin"></i> Creating account…';
    _clearAuthMsg('register-error');

    const { data, error } = await supabaseClient.auth.signUp({
        email: document.getElementById('reg-email').value.trim(),
        password: document.getElementById('reg-password').value,
        options: { data: { username: document.getElementById('reg-username').value.trim() } }
    });

    btn.disabled = false;
    btn.textContent = 'Create Account';
    if (error) _showAuthMsg('register-error', error.message, 'error');
    else if (!data.session) _showAuthMsg('register-error', 'Check your email to confirm your account, then sign in.', 'success');
    else e.target.reset();
}

async function handleForgotPassword(e) {
    e.preventDefault();
    const btn = document.getElementById('forgot-submit-btn');
    btn.disabled = true;
    btn.innerHTML = '<i class="ph ph-circle-notch spin"></i> Sending…';
    _clearAuthMsg('forgot-error');
    document.getElementById('forgot-success').classList.add('hidden');

    const { error } = await supabaseClient.auth.resetPasswordForEmail(
        document.getElementById('forgot-email').value.trim(),
        { redirectTo: window.location.origin + window.location.pathname }
    );

    btn.disabled = false;
    btn.textContent = 'Send Reset Link';
    if (error) {
        _showAuthMsg('forgot-error', error.message, 'error');
    } else {
        document.getElementById('forgot-success').classList.remove('hidden');
        document.getElementById('forgot-email').value = '';
    }
}

async function handleNewPassword(e) {
    e.preventDefault();
    const password = document.getElementById('new-password').value;
    _clearAuthMsg('new-password-error');
    if (!Object.values(checkPasswordStrength(password)).every(Boolean)) {
        _showAuthMsg('new-password-error', 'Use 8+ characters with upper and lower case letters, a number and a symbol.', 'error');
        return;
    }
    if (password !== document.getElementById('new-password-confirm').value) {
        _showAuthMsg('new-password-error', 'Passwords do not match.', 'error');
        return;
    }
    const { error } = await supabaseClient.auth.updateUser({ password });
    if (error) {
        _showAuthMsg('new-password-error', error.message, 'error');
        return;
    }
    passwordRecovery = false;
    history.replaceState(null, '', window.location.pathname);
    e.target.reset();
    showToast('Password changed.');
    navigateToApp();
}

async function handleLogout() {
    const saved = await flushSync();
    if (!saved && !confirm('Your latest changes are not saved online. Sign out anyway?')) return;
    await supabaseClient.auth.signOut();
}

function _showAuthMsg(id, msg, type) {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = msg;
    el.className = type === 'error' ? 'auth-error' : 'auth-success';
}

function _clearAuthMsg(id) {
    const el = document.getElementById(id);
    if (el) { el.textContent = ''; el.classList.add('hidden'); }
}

function checkPasswordStrength(password) {
    return {
        length:    password.length >= 8,
        uppercase: /[A-Z]/.test(password),
        lowercase: /[a-z]/.test(password),
        number:    /[0-9]/.test(password),
        symbol:    /[^A-Za-z0-9]/.test(password)
    };
}

function validateRegisterForm() {
    const username = document.getElementById('reg-username')?.value.trim() || '';
    const email    = document.getElementById('reg-email')?.value.trim() || '';
    const password = document.getElementById('reg-password')?.value || '';
    const confirm  = document.getElementById('reg-confirm')?.value || '';

    const rules = checkPasswordStrength(password);
    const labels = { length: '8+ characters', uppercase: 'Uppercase letter', lowercase: 'Lowercase letter', number: 'Number', symbol: 'Symbol' };
    const ids    = { length: 'rule-length', uppercase: 'rule-upper', lowercase: 'rule-lower', number: 'rule-number', symbol: 'rule-symbol' };

    let passCount = 0;
    Object.entries(rules).forEach(([key, passed]) => {
        if (passed) passCount++;
        const el = document.getElementById(ids[key]);
        if (!el) return;
        el.className = 'rule' + (passed ? ' passed' : '');
        el.innerHTML = `<i class="ph ${passed ? 'ph-check' : 'ph-x'}"></i> ${labels[key]}`;
    });

    // Strength bar
    const fill = document.getElementById('strength-fill');
    if (fill) {
        fill.style.width = `${(passCount / 5) * 100}%`;
        const lvl = passCount <= 1 ? 'weak' : passCount <= 2 ? 'fair' : passCount <= 3 ? 'good' : passCount <= 4 ? 'strong' : 'perfect';
        fill.className = `strength-fill strength-${lvl}`;
    }

    // Confirm password match indicator
    const confirmEl = document.getElementById('confirm-status');
    if (confirmEl) {
        if (confirm.length > 0) {
            const match = password === confirm;
            confirmEl.className = `confirm-status ${match ? 'match' : 'no-match'}`;
            confirmEl.innerHTML = `<i class="ph ${match ? 'ph-check-circle' : 'ph-x-circle'}"></i> ${match ? 'Passwords match' : 'Passwords do not match'}`;
        } else {
            confirmEl.className = 'confirm-status hidden';
            confirmEl.innerHTML = '';
        }
    }

    const allRules = passCount === 5;
    const matched  = password === confirm && confirm.length > 0;
    const btn = document.getElementById('reg-submit-btn');
    if (btn) btn.disabled = !(allRules && matched && email && username);
}

function togglePasswordVisibility(inputId, btn) {
    const input = document.getElementById(inputId);
    if (!input) return;
    const isHidden = input.type === 'password';
    input.type = isHidden ? 'text' : 'password';
    btn.querySelector('i').className = isHidden ? 'ph ph-eye-slash' : 'ph ph-eye';
}

// --- UTILS ---
function copyText(elementId) {
    const text = document.getElementById(elementId).textContent;
    navigator.clipboard.writeText(text).then(
        () => showToast('Prompt copied.'),
        () => showToast('Copying was blocked. Select the text and copy it manually.', 'error'));
}
const copyPrompt = type => copyText(`prompt-${type}-text`);
const copyGlobalPrompt = () => copyText('global-prompt-text');

async function resetAllData() {
    if (!confirm('This will delete all your study data. Your account will remain.\n\nContinue?')) return;
    if (!dataLoaded) {
        showToast('Cannot reset while the server is unreachable.', 'error');
        return;
    }
    stopTimer();
    appData = emptyData();
    saveState();
    const saved = await flushSync();
    showToast(saved ? 'All study data deleted.' : 'Could not delete the online copy yet.', saved ? 'success' : 'error');
    navigate('landing');
}

// --- TIMER RING ---
const RING_CIRCUMFERENCE = 2 * Math.PI * 105; // r=105

function initTimerRing() {
    const fill = document.getElementById('timer-ring-fill');
    if (!fill) return;
    fill.style.strokeDasharray = RING_CIRCUMFERENCE;
    fill.style.strokeDashoffset = 0;
}

function updateTimerRing() {
    const fill = document.getElementById('timer-ring-fill');
    if (!fill || totalTimerDuration === 0) return;
    const progress = timeRemaining / totalTimerDuration;
    fill.style.strokeDashoffset = RING_CIRCUMFERENCE * (1 - progress);
}

// --- MOTIVATIONAL TEXT ROTATION ---
const FOCUS_QUOTES = [
    "Focus now. You're building momentum.",
    "One block closer to your goal.",
    "Stay here. No distractions.",
    "Deep breaths. Let's get it.",
    "You're doing great — keep going.",
    "Silence the noise. Pure focus.",
    "Every minute counts. Stay present."
];
const APLUS_QUOTES = [
    "A+ Mode: Give it everything.",
    "Push your limits. Excellence is a habit.",
    "No shortcuts. No distractions.",
    "Top performers show up fully. Be one.",
    "Your future self will thank you.",
    "Outwork yesterday's version of you."
];
const BREAK_SUGGESTIONS = [
    "Drink water 💧",
    "Stretch your neck and shoulders",
    "Take a short walk",
    "Look away from the screen — 20 seconds",
    "Close your eyes and breathe",
    "Draw something random",
    "Stand up and shake it off"
];

function startMotivRotation(quotes) {
    stopMotivRotation();
    let i = 0;
    const el = document.getElementById('motivational-text');
    motivTextInterval = setInterval(() => {
        i = (i + 1) % quotes.length;
        el.style.opacity = '0';
        setTimeout(() => {
            el.textContent = quotes[i];
            el.style.opacity = '0.85';
        }, 250);
    }, 5000);
}

function stopMotivRotation() {
    if (motivTextInterval) { clearInterval(motivTextInterval); motivTextInterval = null; }
}

function startBreakSuggestions() {
    stopBreakSuggestions();
    let i = 0;
    const el = document.getElementById('break-suggestions');
    el.textContent = BREAK_SUGGESTIONS[0];
    breakSuggInterval = setInterval(() => {
        i = (i + 1) % BREAK_SUGGESTIONS.length;
        el.style.opacity = '0';
        setTimeout(() => {
            el.textContent = BREAK_SUGGESTIONS[i];
            el.style.opacity = '1';
        }, 300);
    }, 4000);
}

function stopBreakSuggestions() {
    if (breakSuggInterval) { clearInterval(breakSuggInterval); breakSuggInterval = null; }
}

// Supabase Configuration
const { url: SUPABASE_URL, key: SUPABASE_KEY } = window.STUDYFLOW_CONFIG; // config.js

const supabaseClient = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY);
console.log('[StudyFlow] Supabase client initialized once');

let currentUser = null;
let syncTimeout = null;
let currentAuthView = 'landing'; // 'landing' | 'login' | 'register' | 'forgot'

// Auth load guards — prevents concurrent loadUserData calls and duplicate listener
let authInitialized = false;
let hasAuthStarted = false;
let isLoadingUserData = false;
let userDataLoadPromise = null;
let isSigningIn = false;

// Data Model
let appData = {
    settings: null,
    subjects: [], // { id, name, examDate, priority, type }
    chapters: [], // { id, subjectId, name, slides, importance, difficulty, blocksTotal }
    sections: [], // { id, chapterId, blockNumber, status: 'pending'|'passed'|'failed', notes: {}, score: 0 }
    plan: [], // { id, sectionId, dayOffset, dateStr, reason, type: 'study'|'review' }
    weakPoints: [] // { sectionId, diagnosticPrompt }
};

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
document.addEventListener('DOMContentLoaded', async () => {
    console.log('[StudyFlow] DOMContentLoaded');

    if (typeof pdfjsLib !== 'undefined') {
        pdfjsLib.GlobalWorkerOptions.workerSrc =
            'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
    }

    // Wire auth landing buttons AFTER DOM is ready
    const signinBtn = document.getElementById('auth-signin-btn');
    const registerBtn = document.getElementById('auth-register-btn');

    if (signinBtn) {
        signinBtn.addEventListener('click', () => {
            navigate('login');
        });
    } else {
        console.error('[StudyFlow] auth-signin-btn not found');
    }

    if (registerBtn) {
        registerBtn.addEventListener('click', () => {
            console.log('[StudyFlow] Create Account clicked');
            navigate('register');
        });
    } else {
        console.error('[StudyFlow] auth-register-btn not found');
    }

    await initAuth();
});

async function initAuth() {
    if (hasAuthStarted) {
        console.log('[StudyFlow] initAuth ignored — already started');
        return;
    }
    hasAuthStarted = true;
    authInitialized = true;
    console.log('[StudyFlow] initAuth started');

    navigate('auth-screen');

    try {
        const { data, error } = await supabaseClient.auth.getSession();

        if (error) {
            console.error('[StudyFlow] initAuth getSession error', error);
        }

        const session = data?.session;

        if (session?.user) {
            console.log('[StudyFlow] initAuth session found', session.user.id);
            currentUser = session.user;
            await loadUserData(currentUser);
            console.log('[StudyFlow] initAuth navigating to app');
            navigateToApp();
            return;
        }

        console.log('[StudyFlow] initAuth no session');
        currentUser = null;
        navigateToAuthScreen();

    } catch (err) {
        console.error('[StudyFlow] initAuth failed', err);
        currentUser = null;
        navigateToAuthScreen();

    } finally {
        isSigningIn = false;
        isLoadingUserData = false;
        userDataLoadPromise = null;
        resetLoginButtonIfExists();
        console.log('[StudyFlow] initAuth finished');
    }

    // --- Single onAuthStateChange listener for ongoing events ---
    supabaseClient.auth.onAuthStateChange(async (event, session) => {
        console.log('[StudyFlow] auth event:', event, '| has session:', !!session);

        if (event === 'SIGNED_IN' || event === 'TOKEN_REFRESHED' || event === 'USER_UPDATED') {
            if (!session?.user) return;

            if (currentUser && !isLoadingUserData && !userDataLoadPromise) {
                console.log('[StudyFlow] user already loaded, forcing navigation');
                navigateToApp();
                resetLoginButtonIfExists();
                return;
            }

            if (!currentUser) {
                currentUser = session.user;
                console.log('[StudyFlow] currentUser set:', currentUser.id);
            }

            if (!isLoadingUserData) {
                await loadUserData(currentUser);
            } else if (userDataLoadPromise) {
                console.log('[StudyFlow] awaiting existing loadUserData promise');
                await userDataLoadPromise;
            }

            navigateToApp();
            resetLoginButtonIfExists();
            return;
        }

        if (event === 'SIGNED_OUT') {
            currentUser = null;
            isSigningIn = false;
            isLoadingUserData = false;
            userDataLoadPromise = null;
            appData = { settings: null, subjects: [], chapters: [], sections: [], plan: [], weakPoints: [] };
            localStorage.removeItem('studyFlowData');
            navigateToAuthScreen();
        }
    });
}

// --- STATE MANAGEMENT ---
function saveState() {
    console.log('[StudyFlow] saveState called');
    localStorage.setItem('studyFlowData', JSON.stringify(appData));
    if (currentUser) debouncedSync();
}

function loadState() {
    const saved = localStorage.getItem('studyFlowData');
    if (saved) {
        appData = JSON.parse(saved);
    }
}

function debouncedSync() {
    clearTimeout(syncTimeout);
    syncTimeout = setTimeout(() => syncToSupabase(), 600);
}

async function syncToSupabase() {
    if (!currentUser) return;
    console.log('[StudyFlow] Saving to Supabase');
    try {
        const { error } = await supabaseClient
            .from('user_study_data')
            .upsert({
                user_id: currentUser.id,
                username: currentUser.user_metadata?.username || currentUser.email?.split('@')[0] || '',
                data: appData,
                updated_at: new Date().toISOString()
            }, { onConflict: 'user_id' });
        if (error) throw error;
        console.log('[StudyFlow] Supabase save success');
    } catch (err) {
        console.warn('[StudyFlow] Supabase save error:', err);
    }
}

async function loadUserData(user) {
    if (!user?.id) return;

    if (isLoadingUserData && userDataLoadPromise) {
        console.log('[StudyFlow] loadUserData already running, awaiting existing promise');
        return userDataLoadPromise;
    }

    isLoadingUserData = true;
    console.log('[StudyFlow] loadUserData started');

    userDataLoadPromise = (async () => {
        try {
            const { data: row, error } = await supabaseClient
                .from('user_study_data')
                .select('data, username, updated_at')
                .eq('user_id', user.id)
                .maybeSingle();

            if (error) throw error;

            if (!row) {
                const localRaw = localStorage.getItem('studyFlowData');
                appData = localRaw
                    ? JSON.parse(localRaw)
                    : { settings: null, subjects: [], chapters: [], sections: [], plan: [], weakPoints: [] };

                await supabaseClient.from('user_study_data').upsert({
                    user_id: user.id,
                    username: user.user_metadata?.username || user.email?.split('@')[0] || '',
                    data: appData,
                    updated_at: new Date().toISOString()
                }, { onConflict: 'user_id' });
            } else {
                const d = row.data || {};
                appData = {
                    settings:   d.settings   ?? null,
                    subjects:   d.subjects   ?? [],
                    chapters:   d.chapters   ?? [],
                    sections:   d.sections   ?? [],
                    plan:       d.plan       ?? [],
                    weakPoints: d.weakPoints ?? []
                };
                localStorage.setItem('studyFlowData', JSON.stringify(appData));
            }

            console.log('[StudyFlow] loadUserData finished');
        } catch (err) {
            console.error('[StudyFlow] loadUserData error', err);
            const saved = localStorage.getItem('studyFlowData');
            if (saved) appData = JSON.parse(saved);
        }
    })();

    try {
        await userDataLoadPromise;
    } finally {
        isLoadingUserData = false;
        userDataLoadPromise = null;
    }
}

function navigateToApp() {
    console.log('[StudyFlow] navigateToApp called');
    if (appData.settings && appData.plan.length > 0) {
        navigate('today-plan');
    } else if (appData.settings) {
        navigate('subjects');
    } else {
        navigate('landing');
    }
}

function navigateToAuthScreen() {
    console.log('[StudyFlow] navigateToAuthScreen called');
    currentAuthView = 'landing';
    navigate('auth-screen');
}

function setLoginButtonLoading(isLoading) {
    const btn = document.getElementById('login-submit-btn');
    if (!btn) return;
    if (isLoading) {
        btn._origLabel = btn._origLabel || btn.innerHTML;
        btn.disabled = true;
        btn.innerHTML = '<i class="ph ph-circle-notch spin"></i> Signing in…';
    } else {
        btn.disabled = false;
        btn.innerHTML = btn._origLabel || 'Sign In';
        btn._origLabel = null;
    }
}

function resetLoginButtonIfExists() {
    setLoginButtonLoading(false);
}

// --- NAVIGATION ---
const AUTH_SCREENS = ['auth-screen', 'login', 'register', 'forgot-password'];

function navigate(screenId) {
    // Guard: redirect unauthenticated users away from app screens
    if (!AUTH_SCREENS.includes(screenId) && !currentUser) {
        navigate('auth-screen');
        return;
    }

    // Track which auth sub-view is active so INITIAL_SESSION can't override user intent
    if (screenId === 'login')            currentAuthView = 'login';
    else if (screenId === 'register')    currentAuthView = 'register';
    else if (screenId === 'forgot-password') currentAuthView = 'forgot';
    else if (screenId === 'auth-screen') currentAuthView = 'landing';

    const target = document.getElementById(screenId);
    if (!target) {
        console.error('[StudyFlow] navigate: element not found →', screenId);
        return;
    }
    document.querySelectorAll('.screen').forEach(s => s.classList.add('hidden'));
    target.classList.remove('hidden');

    // Top Nav visibility
    const nav = document.getElementById('top-nav');
    if ([...AUTH_SCREENS, 'landing', 'setup'].includes(screenId)) {
        nav.classList.add('hidden');
    } else {
        nav.classList.remove('hidden');
        // Update nav active state
        document.querySelectorAll('.nav-btn').forEach(btn => btn.classList.remove('active'));
        const btnMap = { 'today-plan': 0, 'weekly-plan': 1, 'subjects': 2, 'chapters': 2, 'weak-points': 3 };
        const idx = btnMap[screenId];
        if (idx !== undefined) document.querySelectorAll('.nav-btn')[idx].classList.add('active');
    }

    // Screen specific logic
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
        const today      = new Date(); today.setHours(0,0,0,0);
        const diffDays   = Math.ceil((examDate - today) / 86400000);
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
    const count = totalSlides <= 34 ? 2 : totalSlides <= 70 ? 3 : 4;
    const base  = Math.floor(totalSlides / count);
    const extra = totalSlides % count; // first `extra` sections get one more slide
    const sections = [];
    let start = 1;
    for (let i = 0; i < count; i++) {
        const size = base + (i < extra ? 1 : 0);
        const end  = start + size - 1;
        sections.push({ blockNumber: i + 1, sectionName: `Section ${i + 1}`, slideStart: start, slideEnd: end });
        start = end + 1;
    }
    return sections;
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
    if (!subjectId) { alert('Please open a course first.'); return; }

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

// --- SMART PLANNER ALGORITHM ---
function getBlockDuration() {
    const focusBlock = appData.settings?.focusBlock || '45-10';
    return parseInt(focusBlock.split('-')[0]);
}

function generatePlan(noNavigate = false) {
    if(appData.subjects.length === 0 || appData.chapters.length === 0) {
        if (!noNavigate) alert("Please add subjects and chapters first.");
        return;
    }

    appData.plan = []; // reset plan

    const settings = appData.settings || { days: 7, hours: 4, focusBlock: '45-10', targetMode: 'strong' };
    const blockMins = getBlockDuration();
    const blocksPerDay = Math.floor((settings.hours * 60) / blockMins);
    const maxBlocksPerDay = Math.min(blocksPerDay, 6); // Max 4-6 blocks per day rule
    const totalDays = settings.days;

    let pendingSections = appData.sections.filter(s => s.status === 'pending');
    
    // Score sections
    const todayStr = new Date().toISOString().split('T')[0];
    const scoredSections = pendingSections.map(sec => {
        const chap = appData.chapters.find(c => c.id === sec.chapterId);
        const sub = appData.subjects.find(s => s.id === chap.subjectId);
        
        // Days until exam
        const examDate = new Date(sub.examDate);
        const today = new Date();
        const diffTime = examDate - today;
        const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
        
        // Urgency: 10 if exam is today, 1 if exam is far away
        let urgency = 10 - diffDays;
        if(urgency < 1) urgency = 1;
        if(urgency > 10) urgency = 10;
        
        // Effective Priority = 0.6 * priority + 0.4 * urgency + small difficulty bump
        const score = (0.6 * sub.priority) + (0.4 * urgency) + (0.1 * chap.difficulty) + (0.1 * chap.importance);
        
        return { section: sec, chap, sub, score, diffDays, examDateStr: sub.examDate };
    });

    // Sort by score descending
    scoredSections.sort((a, b) => b.score - a.score);

    let planImpossible = false;
    let warnings = [];

    // Distribute sections across days
    for (let dayOffset = 0; dayOffset < totalDays; dayOffset++) {
        let currentDate = new Date();
        currentDate.setDate(currentDate.getDate() + dayOffset);
        const currentIsoDate = currentDate.toISOString().split('T')[0];

        let dayBlocks = 0;
        
        // Check if tomorrow is an exam for any subject
        let reviewSubjects = appData.subjects.filter(sub => {
            const exDate = new Date(sub.examDate);
            const tmrw = new Date(currentDate);
            tmrw.setDate(tmrw.getDate() + 1);
            return exDate.toISOString().split('T')[0] === tmrw.toISOString().split('T')[0];
        });

        if (reviewSubjects.length > 0) {
            // It's a review day! No new tasks allowed.
            reviewSubjects.forEach(sub => {
                if(dayBlocks < maxBlocksPerDay) {
                    appData.plan.push({
                        id: 'plan_' + Date.now() + Math.random(),
                        sectionId: null, // Review task
                        subjectId: sub.id,
                        dayOffset,
                        dateStr: currentIsoDate,
                        type: 'review',
                        reason: `Exam is tomorrow! Protect this day for final ${sub.name} revision.`
                    });
                    dayBlocks++;
                }
            });
            continue; // Skip adding new study blocks for this day
        }

        // Add regular study blocks
        for (let i = 0; i < scoredSections.length; i++) {
            if (dayBlocks >= maxBlocksPerDay) break;
            
            let item = scoredSections[i];
            if (!item.planned) {
                // Determine reason
                let reason = `High priority chapter (${item.chap.importance}/10) & hard difficulty.`;
                if(item.diffDays <= 3) reason = `Exam is in ${item.diffDays} days! ` + reason;

                appData.plan.push({
                    id: 'plan_' + Date.now() + Math.random(),
                    sectionId: item.section.id,
                    subjectId: item.sub.id,
                    dayOffset,
                    dateStr: currentIsoDate,
                    type: 'study',
                    reason: reason
                });
                item.planned = true;
                dayBlocks++;
            }
        }
    }

    const unplanned = scoredSections.filter(s => !s.planned);
    if(unplanned.length > 0) {
        warnings.push(`Warning: ${unplanned.length} sections could not be fit into your schedule based on your daily capacity. Consider increasing study hours.`);
    }

    if(warnings.length > 0) {
        localStorage.setItem('studyFlowWarnings', JSON.stringify(warnings));
    } else {
        localStorage.removeItem('studyFlowWarnings');
    }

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
        saveState();
        return;
    }
    const activeId = [...document.querySelectorAll('.screen')].find(s => !s.classList.contains('hidden'))?.id;
    generatePlan(true);
    if (activeId) navigate(activeId);
}

// --- WEEKLY PLAN ---
function renderWeeklyPlan() {
    const warnings = JSON.parse(localStorage.getItem('studyFlowWarnings') || '[]');
    const warnContainer = document.getElementById('plan-warnings');
    warnContainer.innerHTML = '';
    if (warnings.length > 0) {
        warnings.forEach(w => {
            warnContainer.innerHTML += `<div class="plan-warning">${w}</div>`;
        });
    }

    const grid = document.getElementById('weekly-schedule');
    grid.innerHTML = '';

    // Group by dayOffset
    const grouped = {};
    appData.plan.forEach(task => {
        if(!grouped[task.dayOffset]) grouped[task.dayOffset] = [];
        grouped[task.dayOffset].push(task);
    });

    const planDays = appData.settings?.days || 7;
    for(let i=0; i<planDays; i++) {
        const tasks = grouped[i] || [];
        const d = new Date();
        d.setDate(d.getDate() + i);
        const dateStr = d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
        
        let tasksHtml = tasks.map(t => {
            const sub = appData.subjects.find(s => s.id === t.subjectId);
            if(t.type === 'review') {
                return `<div class="task-card" style="border-left-color: var(--accent)">
                    <div class="task-title"><span class="badge review">Review</span> ${_esc(sub.name)}</div>
                    <span class="task-reason">${_esc(t.reason)}</span>
                </div>`;
            } else {
                const sec = appData.sections.find(s => s.id === t.sectionId);
                const chap = appData.chapters.find(c => c.id === sec.chapterId);
                let statusBadge = '';
                if(sec.status === 'passed') statusBadge = '<span class="badge success">Done</span>';
                if(sec.status === 'failed') statusBadge = '<span class="badge urgent">Weak</span>';

                const secLabel = sec.sectionName || `Block ${sec.blockNumber}`;
                return `<div class="task-card">
                    <div class="task-title">${statusBadge} ${_esc(chap.name)} — ${_esc(secLabel)}</div>
                    <span class="task-reason">${_esc(t.reason)}</span>
                </div>`;
            }
        }).join('');

        if(tasks.length === 0) tasksHtml = '<span class="text-muted text-sm">No tasks. Rest day!</span>';

        grid.innerHTML += `
            <div class="day-card">
                <div class="day-header">
                    <h3>Day ${i+1}</h3>
                    <span class="text-muted text-sm">${dateStr}</span>
                </div>
                <div class="day-tasks">${tasksHtml}</div>
            </div>
        `;
    }
}

// --- TODAY PLAN ---
function renderTodayPlan() {
    const todayIso = new Date().toISOString().split('T')[0];
    document.getElementById('today-date-badge').textContent = new Date().toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
    
    // Check if tasks from previous days were skipped
    rescheduleSkippedTasks(todayIso);

    const todayTasks = appData.plan.filter(t => t.dateStr === todayIso);
    const list = document.getElementById('today-tasks');
    list.innerHTML = '';

    let completedCount = 0;

    todayTasks.forEach(t => {
        const sub = appData.subjects.find(s => s.id === t.subjectId);
        if(t.type === 'review') {
            list.innerHTML += `
                <div class="list-item">
                    <div class="list-item-content">
                        <h4><span class="badge review">Review Day</span> ${_esc(sub.name)}</h4>
                        <div class="list-item-meta">${_esc(t.reason)}</div>
                    </div>
                    <button class="btn-secondary" onclick="openGlobalPrompt('reviewday', '${sub.id}')">Prompts</button>
                </div>
            `;
        } else {
            const sec = appData.sections.find(s => s.id === t.sectionId);
            const chap = appData.chapters.find(c => c.id === sec.chapterId);
            
            const secLabel = sec.sectionName || `Block ${sec.blockNumber}`;
            let btnHtml = `<button class="btn-primary" onclick="startFocus('${sec.id}')"><i class="ph ph-play"></i> Start</button>`;
            if(sec.status === 'passed') {
                completedCount++;
                btnHtml = `<button class="btn-success disabled" disabled><i class="ph ph-check"></i> Done</button>`;
            } else if (sec.status === 'failed') {
                btnHtml = `<button class="btn-secondary" onclick="reviewWeakPoint('${sec.id}')">Review Weakness</button>`;
            }

            list.innerHTML += `
                <div class="list-item">
                    <div class="list-item-content">
                        <h4>${_esc(chap.name)} <span class="text-muted" style="font-weight:400">— ${_esc(secLabel)}</span></h4>
                        <div class="list-item-meta">
                            <span class="badge">${_esc(sub.name)}</span>
                            ${sec.slideStart ? `<span>Slides ${sec.slideStart}–${sec.slideEnd}</span>` : ''}
                        </div>
                    </div>
                    ${btnHtml}
                </div>
            `;
        }
    });

    if(todayTasks.length === 0) {
        list.innerHTML = `<div class="card text-center"><h3 class="text-muted">No tasks today!</h3><p>Enjoy your rest day or generate a new plan.</p></div>`;
    }

    const progressPct = todayTasks.length > 0 ? Math.round((completedCount / todayTasks.filter(t => t.type==='study').length) * 100) : 0;
    document.getElementById('today-progress-fill').style.width = `${progressPct || 0}%`;
    document.getElementById('today-progress-text').textContent = `${progressPct || 0}%`;
}

// Reschedule: move pending tasks from past dates to today
function rescheduleSkippedTasks(todayIso) {
    let changed = false;
    appData.plan.forEach(t => {
        if(t.dateStr < todayIso && t.type === 'study') {
            const sec = appData.sections.find(s => s.id === t.sectionId);
            if(sec && sec.status === 'pending') {
                t.dateStr = todayIso;
                t.reason = "Rescheduled from a previous day.";
                changed = true;
            }
        }
    });
    if(changed) saveState();
}

// --- FOCUS TIMER ---
function startFocus(sectionId) {
    const section = appData.sections.find(s => s.id === sectionId);
    const chapter = appData.chapters.find(c => c.id === section.chapterId);
    const title = `${chapter.name}: ${section.sectionName || `Block ${section.blockNumber}`}`;
    currentFocusSection = sectionId;
    document.getElementById('focus-task-title').textContent = title;
    
    // Set time based on settings
    const focusMins = parseInt(appData.settings.focusBlock.split('-')[0]);
    timeRemaining = focusMins * 60;
    totalTimerDuration = timeRemaining;
    updateTimerDisplay();
    
    // A+ Mode motivation
    let motivs = ["You're on track!", "Deep breaths. Let's focus.", "One block closer to your goal."];
    if(appData.settings.targetMode === 'aplus') {
        motivs = ["A+ Mode Active: Give it 100%!", "Push your limits. Excellence is a habit.", "No distractions. Pure focus."];
    }
    document.getElementById('motivational-text').textContent = motivs[Math.floor(Math.random()*motivs.length)];

    document.getElementById('focus-mode-label').textContent = "FOCUS";
    document.getElementById('focus-mode-label').style.color = "";

    navigate('focus');
    initTimerRing();
    startMotivRotation(motivs);
}

function updateTimerDisplay() {
    const m = Math.floor(timeRemaining / 60);
    const s = timeRemaining % 60;
    document.getElementById('timer-display').textContent = `${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
    updateTimerRing();
}

function toggleTimer() {
    const btn = document.getElementById('btn-timer-start');
    if (timerState === 'stopped' || timerState === 'paused') {
        timerState = 'running';
        btn.textContent = 'Pause';
        document.getElementById('timer-ring-wrapper').classList.add('running');
        timerInterval = setInterval(() => {
            timeRemaining--;
            updateTimerDisplay();
            if (timeRemaining <= 0) {
                clearInterval(timerInterval);
                handleTimerComplete();
            }
        }, 1000);
    } else {
        timerState = 'paused';
        btn.textContent = 'Resume';
        document.getElementById('timer-ring-wrapper').classList.remove('running');
        clearInterval(timerInterval);
    }
}

function resetTimer() {
    clearInterval(timerInterval);
    timerState = 'stopped';
    document.getElementById('btn-timer-start').textContent = 'Start';
    
    if(document.getElementById('focus-mode-label').textContent === 'BREAK') {
        const breakMins = parseInt(appData.settings.focusBlock.split('-')[1]);
        timeRemaining = breakMins * 60;
    } else {
        const focusMins = parseInt(appData.settings.focusBlock.split('-')[0]);
        timeRemaining = focusMins * 60;
    }
    totalTimerDuration = timeRemaining;
    document.getElementById('timer-ring-wrapper').classList.remove('running');
    updateTimerDisplay();
}

function handleTimerComplete() {
    timerState = 'stopped';
    document.getElementById('btn-timer-start').textContent = 'Start';
    
    // Play sound (optional) - omitted for pure HTML simplicity without assets
    
    document.getElementById('timer-ring-wrapper').classList.remove('running');

    if (document.getElementById('focus-mode-label').textContent === 'FOCUS') {
        // Switch to Break
        const breakMins = parseInt(appData.settings.focusBlock.split('-')[1]);
        timeRemaining = breakMins * 60;
        totalTimerDuration = timeRemaining;
        document.getElementById('focus-mode-label').textContent = "BREAK";
        document.getElementById('focus-mode-label').style.color = "var(--success)";
        // hide motiv text, show break suggestions
        stopMotivRotation();
        document.getElementById('motivational-text').classList.add('hidden');
        document.getElementById('break-suggestions').classList.remove('hidden');
        startBreakSuggestions();
        updateTimerDisplay();
    } else {
        // Break is over
        stopBreakSuggestions();
        document.getElementById('break-suggestions').classList.add('hidden');
        document.getElementById('motivational-text').classList.remove('hidden');
        finishBlock();
    }
}

function finishBlock() {
    clearInterval(timerInterval);
    timerState = 'stopped';
    document.getElementById('btn-timer-start').textContent = 'Start';
    document.getElementById('timer-ring-wrapper').classList.remove('running');
    stopMotivRotation();
    stopBreakSuggestions();
    document.getElementById('break-suggestions').classList.add('hidden');
    document.getElementById('motivational-text').classList.remove('hidden');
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
Section: Block ${sec.blockNumber}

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
    const sec = appData.sections.find(s => s.id === currentFocusSection);
    const score = parseInt(document.getElementById('quiz-score').value) || 0;
    
    sec.notes = {
        understood: document.getElementById('note-understood').value,
        confused: document.getElementById('note-confused').value,
        keypoints: document.getElementById('note-keypoints').value,
        mistakes: document.getElementById('note-mistakes').value,
    };
    sec.score = score;

    const passScore = appData.settings.targetMode === 'aplus' ? 75 : 70;
    
    if (score >= passScore) {
        sec.status = 'passed';
        blocksCompletedToday++;
        if(blocksCompletedToday >= 3) {
            alert("Great job! You've completed 3 blocks today. Consider taking a longer break.");
        }
    } else {
        sec.status = 'failed';
        
        // Add to weak points
        const chap = appData.chapters.find(c => c.id === sec.chapterId);
        const sub = appData.subjects.find(s => s.id === chap.subjectId);
        
        appData.weakPoints.push({
            id: 'wp_' + Date.now(),
            sectionId: sec.id,
            prompt: `Identify only weak concepts regarding "${chap.name}" in "${sub.name}" and fix them step by step. I struggled with: ${sec.notes.confused}. Do not re-explain everything.`
        });
    }

    saveState();
    navigate('today-plan');
}

// --- WEAK POINTS & REVIEW ---
function renderWeakPoints() {
    const list = document.getElementById('weak-points-list');
    list.innerHTML = '';

    appData.weakPoints.forEach(wp => {
        const sec = appData.sections.find(s => s.id === wp.sectionId);
        const chap = appData.chapters.find(c => c.id === sec.chapterId);
        
        list.innerHTML += `
            <div class="list-item">
                <div class="list-item-content">
                    <h4>${_esc(chap.name)} (Block ${sec.blockNumber})</h4>
                    <div class="list-item-meta">Score was: ${sec.score}%</div>
                </div>
                <button class="btn-secondary small" onclick="viewDiagnosticPrompt('${wp.id}')">Diagnostic AI</button>
            </div>
        `;
    });

    if(appData.weakPoints.length === 0) {
        list.innerHTML = `<p class="text-center text-muted">No weak points found. Great job!</p>`;
        document.getElementById('prompt-diagnostic-text').textContent = "No weak points yet.";
    } else {
        document.getElementById('prompt-diagnostic-text').textContent = "Select a topic below to generate its diagnostic prompt.";
    }
}

function viewDiagnosticPrompt(wpId) {
    const wp = appData.weakPoints.find(w => w.id === wpId);
    document.getElementById('prompt-diagnostic-text').textContent = wp.prompt;
    window.scrollTo({ top: 0, behavior: 'smooth' });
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
async function handleLogin(event) {
    event.preventDefault();
    console.log('[StudyFlow] Sign In clicked');

    if (isSigningIn) {
        console.log('[StudyFlow] Sign In ignored — already signing in');
        return;
    }

    isSigningIn = true;
    setLoginButtonLoading(true);
    _clearAuthMsg('login-error');

    try {
        console.log('[StudyFlow] Sign In started before Supabase call');

        const email = document.getElementById('login-email').value.trim();
        const password = document.getElementById('login-password').value;

        const { data, error } = await supabaseClient.auth.signInWithPassword({ email, password });

        console.log('[StudyFlow] Sign In Supabase response received', {
            hasUser: !!data?.user,
            hasSession: !!data?.session,
            hasError: !!error
        });

        if (error) {
            console.error('[StudyFlow] Sign In error', error);
            _showAuthMsg('login-error', error.message, 'error');
            return;
        }

        if (data?.user) {
            currentUser = data.user;
            await loadUserData(currentUser);
            navigateToApp();
            return;
        }

        console.warn('[StudyFlow] Sign In returned no user and no error');

    } catch (err) {
        console.error('[StudyFlow] Sign In failed', err);
        _showAuthMsg('login-error', err.message || 'Sign in failed. Please try again.', 'error');

    } finally {
        isSigningIn = false;
        setLoginButtonLoading(false);
        console.log('[StudyFlow] Sign In finished finally');
    }
}

async function handleRegister(e) {
    e.preventDefault();
    const btn = document.getElementById('reg-submit-btn');
    const origLabel = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = '<i class="ph ph-circle-notch spin"></i> Creating account…';
    _clearAuthMsg('register-error');

    const { data, error } = await supabaseClient.auth.signUp({
        email: document.getElementById('reg-email').value.trim(),
        password: document.getElementById('reg-password').value,
        options: { data: { username: document.getElementById('reg-username').value.trim() } }
    });

    if (error) {
        btn.disabled = false;
        btn.innerHTML = origLabel;
        _showAuthMsg('register-error', error.message, 'error');
        return;
    }

    if (!data.session) {
        btn.disabled = false;
        btn.innerHTML = origLabel;
        _showAuthMsg('register-error', 'Check your email to confirm your account, then sign in.', 'error');
    }
    // On success with session, onAuthStateChange SIGNED_IN handles navigation
}

async function handleForgotPassword(e) {
    e.preventDefault();
    const btn = document.getElementById('forgot-submit-btn');
    const origLabel = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = '<i class="ph ph-circle-notch spin"></i> Sending…';
    _clearAuthMsg('forgot-error');
    document.getElementById('forgot-success').classList.add('hidden');

    const { error } = await supabaseClient.auth.resetPasswordForEmail(
        document.getElementById('forgot-email').value.trim(),
        { redirectTo: window.location.origin + window.location.pathname }
    );

    btn.disabled = false;
    btn.innerHTML = origLabel;

    if (error) {
        _showAuthMsg('forgot-error', error.message, 'error');
    } else {
        document.getElementById('forgot-success').classList.remove('hidden');
        document.getElementById('forgot-email').value = '';
    }
}

async function handleLogout() {
    await supabaseClient.auth.signOut();
    // onAuthStateChange SIGNED_OUT handles clearing data and navigation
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
function copyPrompt(type) {
    const text = document.getElementById(`prompt-${type}-text`).textContent;
    navigator.clipboard.writeText(text).then(() => {
        alert("Prompt copied to clipboard!");
    });
}

function copyGlobalPrompt() {
    const text = document.getElementById(`global-prompt-text`).textContent;
    navigator.clipboard.writeText(text).then(() => {
        alert("Prompt copied to clipboard!");
    });
}

async function resetAllData() {
    if (!confirm('This will delete all your study data. Your account will remain.\n\nContinue?')) return;
    appData = { settings: null, subjects: [], chapters: [], sections: [], plan: [], weakPoints: [] };
    localStorage.removeItem('studyFlowData');
    localStorage.removeItem('studyFlowWarnings');
    if (currentUser) {
        await supabaseClient
            .from('user_study_data')
            .upsert({
                user_id: currentUser.id,
                username: currentUser.user_metadata?.username || currentUser.email?.split('@')[0] || '',
                data: {},
                updated_at: new Date().toISOString()
            }, { onConflict: 'user_id' });
    }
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

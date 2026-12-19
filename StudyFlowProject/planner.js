// Planning rules. No DOM, storage or network, so they can be tested in Node.
// Dates are local calendar keys ('YYYY-MM-DD'): toISOString() would give the UTC day,
// which is yesterday in Saudi Arabia until 03:00.
(function (root) {
    const pad = n => String(n).padStart(2, '0');

    function dateKey(date = new Date()) {
        return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
    }

    function parseKey(key) {
        const [y, m, d] = key.split('-').map(Number);
        return { y, m, d };
    }

    function addDays(key, n) {
        const { y, m, d } = parseKey(key);
        return dateKey(new Date(y, m - 1, d + n));
    }

    function daysBetween(from, to) {
        const a = parseKey(from);
        const b = parseKey(to);
        return Math.round((Date.UTC(b.y, b.m - 1, b.d) - Date.UTC(a.y, a.m - 1, a.d)) / 86400000);
    }

    function splitIntoSections(totalSlides) {
        const wanted = totalSlides <= 34 ? 2 : totalSlides <= 70 ? 3 : 4;
        const count = Math.max(1, Math.min(wanted, totalSlides));
        const base = Math.floor(totalSlides / count);
        const extra = totalSlides % count;
        const sections = [];
        let start = 1;
        for (let i = 0; i < count; i++) {
            const end = start + base + (i < extra ? 1 : 0) - 1;
            sections.push({ blockNumber: i + 1, sectionName: `Section ${i + 1}`, slideStart: start, slideEnd: end });
            start = end + 1;
        }
        return sections;
    }

    function blocksPerDay(settings) {
        const minutes = parseInt(settings.focusBlock, 10);
        return Math.max(1, Math.min(6, Math.floor((settings.hours * 60) / minutes)));
    }

    // Returns { plan, warnings }. Sections are never scheduled on or after their exam day
    // (except today, when the exam is today), and the day before an exam is kept for revision.
    function buildPlan(data, today = dateKey()) {
        const settings = data.settings || { days: 7, hours: 4, focusBlock: '45-10' };
        const sectionById = new Map(data.sections.map(s => [s.id, s]));
        const chapterById = new Map(data.chapters.map(c => [c.id, c]));
        const subjectById = new Map(data.subjects.map(s => [s.id, s]));

        const queue = [];
        const passedExams = new Set();
        for (const section of data.sections) {
            if (section.status !== 'pending') continue;
            const chapter = chapterById.get(section.chapterId);
            const subject = chapter && subjectById.get(chapter.subjectId);
            if (!subject) continue;
            const daysLeft = daysBetween(today, subject.examDate);
            if (daysLeft < 0) {
                passedExams.add(subject.name);
                continue;
            }
            const urgency = Math.max(1, Math.min(10, 10 - daysLeft));
            const score = 0.6 * subject.priority + 0.4 * urgency + 0.1 * chapter.difficulty + 0.1 * chapter.importance;
            queue.push({ section, chapter, subject, daysLeft, score });
        }
        queue.sort((a, b) => b.score - a.score);

        // Work already finished today stays on today's list and uses today's capacity.
        const plan = (data.plan || [])
            .filter(t => t.type === 'study' && t.dateStr === today && sectionById.get(t.sectionId)
                && sectionById.get(t.sectionId).status !== 'pending')
            .map(t => ({ ...t, dayOffset: 0 }));

        const capacity = blocksPerDay(settings);
        for (let dayOffset = 0; dayOffset < settings.days; dayOffset++) {
            const day = addDays(today, dayOffset);
            let used = plan.filter(t => t.dateStr === day).length;

            const examTomorrow = data.subjects.filter(s => s.examDate === addDays(day, 1));
            if (examTomorrow.length > 0) {
                for (const subject of examTomorrow) {
                    if (used >= capacity) break;
                    plan.push({
                        id: `review_${day}_${subject.id}`, sectionId: null, subjectId: subject.id, dayOffset,
                        dateStr: day, type: 'review',
                        reason: `Exam is tomorrow! Protect this day for final ${subject.name} revision.`
                    });
                    used++;
                }
                continue;
            }

            for (const item of queue) {
                if (used >= capacity) break;
                const beforeExam = day < item.subject.examDate || (dayOffset === 0 && item.daysLeft === 0);
                if (item.planned || !beforeExam) continue;
                const urgent = item.daysLeft <= 3 ? `Exam is in ${item.daysLeft} day${item.daysLeft === 1 ? '' : 's'}. ` : '';
                plan.push({
                    id: `study_${day}_${item.section.id}`, sectionId: item.section.id, subjectId: item.subject.id,
                    dayOffset, dateStr: day, type: 'study',
                    reason: `${urgent}Importance ${item.chapter.importance}/10, difficulty ${item.chapter.difficulty}/10.`
                });
                item.planned = true;
                used++;
            }
        }

        const warnings = [];
        const left = queue.filter(item => !item.planned).length;
        if (left > 0) {
            warnings.push(`${left} section${left === 1 ? '' : 's'} did not fit before the exam or inside the plan. Add study hours or plan more days.`);
        }
        for (const name of passedExams) {
            warnings.push(`The exam date for ${name} has passed, so its sections are not scheduled.`);
        }
        return { plan, warnings };
    }

    // Moves unfinished study tasks from earlier days to today. Returns true if anything moved.
    function carryOver(data, today = dateKey()) {
        let moved = false;
        for (const task of data.plan) {
            if (task.type !== 'study' || task.dateStr >= today) continue;
            const section = data.sections.find(s => s.id === task.sectionId);
            if (section && section.status === 'pending') {
                task.dateStr = today;
                task.reason = 'Carried over from an earlier day.';
                moved = true;
            }
        }
        return moved;
    }

    function parseScore(value) {
        const text = String(value).trim();
        const score = Number(text);
        return text !== '' && Number.isInteger(score) && score >= 0 && score <= 100 ? score : null;
    }

    // Stores a quiz result. A failed section has exactly one weak point; passing removes it.
    function recordReview(data, sectionId, score, notes) {
        const section = data.sections.find(s => s.id === sectionId);
        const chapter = data.chapters.find(c => c.id === section.chapterId);
        const subject = data.subjects.find(s => s.id === chapter.subjectId);
        const passed = score >= (data.settings && data.settings.targetMode === 'aplus' ? 75 : 70);

        section.notes = notes;
        section.score = score;
        section.status = passed ? 'passed' : 'failed';
        data.weakPoints = data.weakPoints.filter(w => w.sectionId !== sectionId);
        if (!passed) {
            data.weakPoints.push({
                id: `wp_${sectionId}`,
                sectionId,
                prompt: `Identify only weak concepts regarding "${chapter.name}" (${section.sectionName}) in "${subject.name}" and fix them step by step. I struggled with: ${notes.confused || 'not noted'}. Do not re-explain everything.`
            });
        }
        return passed;
    }

    const Planner = { dateKey, addDays, daysBetween, splitIntoSections, blocksPerDay, buildPlan, carryOver, parseScore, recordReview };
    if (typeof module !== 'undefined' && module.exports) module.exports = Planner;
    else root.Planner = Planner;
})(typeof window !== 'undefined' ? window : globalThis);

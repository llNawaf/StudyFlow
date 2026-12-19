const test = require('node:test');
const assert = require('node:assert/strict');
const P = require('../StudyFlowProject/planner.js');

const TODAY = '2026-03-10';

function data({ exam = '2026-03-20', sections = 3, hours = 4, days = 7 } = {}) {
    return {
        settings: { days, hours, focusBlock: '45-10', targetMode: 'strong' },
        subjects: [{ id: 'math', name: 'Math', examDate: exam, priority: 5 }],
        chapters: [{ id: 'ch1', subjectId: 'math', name: 'Limits', importance: 5, difficulty: 5 }],
        sections: Array.from({ length: sections }, (_, i) => ({
            id: `s${i + 1}`, chapterId: 'ch1', blockNumber: i + 1, sectionName: `Section ${i + 1}`, status: 'pending'
        })),
        plan: [],
        weakPoints: []
    };
}

test('dates are local calendar days, including just after midnight', () => {
    assert.equal(P.dateKey(new Date(2026, 2, 10, 0, 30)), '2026-03-10');
    assert.equal(P.addDays('2026-02-28', 1), '2026-03-01');
    assert.equal(P.daysBetween('2026-03-10', '2026-03-20'), 10);
});

test('sections cover every slide exactly once, even for very short files', () => {
    for (const slides of [1, 2, 3, 34, 35, 71, 200]) {
        const parts = P.splitIntoSections(slides);
        assert.equal(parts[0].slideStart, 1);
        assert.equal(parts.at(-1).slideEnd, slides);
        parts.forEach((p, i) => {
            assert.ok(p.slideEnd >= p.slideStart, `empty section for ${slides} slides`);
            if (i) assert.equal(p.slideStart, parts[i - 1].slideEnd + 1);
        });
    }
});

test('nothing is scheduled on or after the exam day', () => {
    const { plan, warnings } = P.buildPlan(data({ exam: '2026-03-13', sections: 20, hours: 2 }), TODAY);
    assert.ok(plan.every(t => t.dateStr < '2026-03-13'));
    assert.match(warnings[0], /did not fit/);
});

test('the day before an exam is kept for revision', () => {
    const { plan } = P.buildPlan(data({ exam: '2026-03-13' }), TODAY);
    assert.deepEqual(plan.filter(t => t.dateStr === '2026-03-12').map(t => t.type), ['review']);
});

test('a course whose exam has passed is not scheduled', () => {
    const { plan, warnings } = P.buildPlan(data({ exam: '2026-03-01' }), TODAY);
    assert.equal(plan.length, 0);
    assert.match(warnings[0], /has passed/);
});

test('daily capacity is respected and finished work stays on today', () => {
    const d = data({ sections: 8, hours: 2 });
    d.plan = P.buildPlan(d, TODAY).plan;
    d.sections[0].status = 'passed';
    const { plan } = P.buildPlan(d, TODAY);
    const todays = plan.filter(t => t.dateStr === TODAY);
    assert.equal(todays.length, 2);
    assert.ok(todays.some(t => t.sectionId === 's1'));
});

test('unfinished tasks from earlier days move to today', () => {
    const d = data();
    d.plan = P.buildPlan(d, TODAY).plan;
    assert.equal(P.carryOver(d, '2026-03-11'), true);
    assert.ok(d.plan.every(t => t.dateStr >= '2026-03-11'));
    assert.equal(P.carryOver(d, '2026-03-11'), false);
});

test('scores must be whole numbers from 0 to 100', () => {
    for (const bad of ['', '  ', '-1', '101', '70.5', 'abc']) assert.equal(P.parseScore(bad), null, bad);
    assert.equal(P.parseScore('0'), 0);
    assert.equal(P.parseScore('100'), 100);
});

test('failing twice keeps one weak point and passing removes it', () => {
    const d = data();
    assert.equal(P.recordReview(d, 's1', 40, { confused: 'epsilon' }), false);
    P.recordReview(d, 's1', 50, { confused: 'delta' });
    assert.equal(d.weakPoints.length, 1);
    assert.match(d.weakPoints[0].prompt, /delta/);
    assert.equal(P.recordReview(d, 's1', 90, {}), true);
    assert.equal(d.weakPoints.length, 0);
});

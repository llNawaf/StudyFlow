// Browser tests against a LOCAL Supabase stack (`supabase start`). They create throwaway accounts.
import { test, expect } from '@playwright/test';
import { execSync } from 'node:child_process';

const env = Object.fromEntries(execSync('supabase status -o env', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    .split('\n').filter(l => l.includes('=')).map(l => [l.split('=')[0], l.slice(l.indexOf('=') + 1).replace(/"/g, '')]));
if (!env.API_URL?.startsWith('http://127.0.0.1')) throw new Error('These tests only run against a local stack.');

const config = `window.STUDYFLOW_CONFIG = { url: '${env.API_URL}', key: '${env.PUBLISHABLE_KEY}' };`;
const password = `Test-${Math.random().toString(36).slice(2)}-9aA!`;
const newEmail = () => `e2e.${Date.now()}.${Math.random().toString(36).slice(2, 6)}@example.com`;
const inDays = n => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
let slides;

test.beforeAll(async ({ browser }) => {
    const page = await browser.newPage();
    await page.setContent(Array.from({ length: 36 }, (_, i) => `<h1 style="page-break-after:always">Slide ${i + 1}</h1>`).join(''));
    slides = { name: 'lecture.pdf', mimeType: 'application/pdf', buffer: await page.pdf() };
    await page.close();
});

let errors;
test.beforeEach(async ({ context, page }) => {
    await context.route('**/config.js', r => r.fulfill({ contentType: 'text/javascript', body: config }));
    errors = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('dialog', d => d.accept());
});
test.afterEach(() => expect(errors).toEqual([]));

async function register(page, email = newEmail()) {
    await page.goto('/');
    await page.click('#auth-register-btn');
    await page.fill('#reg-username', 'Test Student');
    await page.fill('#reg-email', email);
    await page.fill('#reg-password', password);
    await page.fill('#reg-confirm', password);
    await page.click('#reg-submit-btn');
    await expect(page.locator('#landing')).toBeVisible();
    return email;
}

async function signIn(page, email, pass = password) {
    await page.click('#auth-signin-btn');
    await page.fill('#login-email', email);
    await page.fill('#login-password', pass);
    await page.click('#login-submit-btn');
}

const nav = (page, screen) => page.locator(`.nav-btn[data-screen="${screen}"]`).click();

async function buildPlan(page, course = 'Algorithms', chapter = 'Graphs') {
    await page.getByRole('button', { name: /Create Weekly Plan/ }).click();
    await page.click('#setup-form button[type=submit]');
    await page.getByRole('button', { name: /Add Course/ }).click();
    await page.fill('#subject-name', course);
    await page.fill('#exam-date', inDays(12));
    await page.click('#subject-submit-btn');
    await page.getByRole('button', { name: /Add Chapter/ }).first().click();
    await page.fill('#new-chap-name', chapter);
    await page.setInputFiles('#chapter-file-input', slides);
    await expect(page.locator('#new-chap-slides')).toHaveValue('36');
    await page.click('#confirm-add-chapter-btn');
    await page.click('#btn-generate-plan');
    await expect(page.locator('#weekly-schedule .task-card').first()).toBeVisible();
}

const cloudSaved = page => page.waitForResponse(r => r.url().includes('/rest/v1/user_study_data') && r.request().method() === 'POST' && r.ok());

test('register, plan, focus, fail a quiz, retake and pass, then sign back in', async ({ page }) => {
    const email = await register(page);
    await buildPlan(page);
    await nav(page, 'today-plan');
    await page.getByRole('button', { name: /Start/ }).first().click();
    await expect(page.locator('#focus-task-title')).toHaveText('Graphs: Section 1');
    await page.getByRole('button', { name: 'Finish' }).click();

    await page.getByRole('button', { name: /Save & Complete/ }).click();
    await expect(page.locator('#toast')).toContainText('0 to 100');
    await page.fill('#note-confused', 'topological order');
    await page.fill('#quiz-score', '40');
    await page.getByRole('button', { name: /Save & Complete/ }).click();

    await page.getByRole('button', { name: 'Review Weakness' }).click();
    await expect(page.locator('#prompt-diagnostic-text')).toContainText('topological order');
    await page.getByRole('button', { name: 'Retake' }).click();
    await page.getByRole('button', { name: 'Finish' }).click();
    await page.fill('#quiz-score', '90');
    const saved = cloudSaved(page);
    await page.getByRole('button', { name: /Save & Complete/ }).click();
    await saved;
    await expect(page.locator('#today-progress-text')).toHaveText('1 of 3 done');
    await nav(page, 'weak-points');
    await expect(page.locator('#weak-points-list')).toContainText('No weak points');

    await page.locator('.nav-logout-btn').click();
    await expect(page.locator('#auth-screen')).toBeVisible();
    await signIn(page, email);
    await expect(page.locator('#today-progress-text')).toHaveText('1 of 3 done');
});

test('course and chapter names are shown as text, never run as markup', async ({ page }) => {
    await register(page);
    await buildPlan(page, '<img src=x onerror="window.__x=1">', `O'Brien "<b>graphs</b>"`);
    for (const screen of ['today-plan', 'weekly-plan', 'subjects']) await nav(page, screen);
    await expect(page.locator('#subjects-list')).toContainText('<b>graphs</b>');
    expect(await page.evaluate(() => window.__x)).toBeUndefined();
});

test('a new account in the same browser never sees or uploads the previous data', async ({ page }) => {
    await register(page);
    const saved = cloudSaved(page);
    await buildPlan(page, 'Private course');
    await saved;
    await page.locator('.nav-logout-btn').click();
    await expect(page.locator('#auth-screen')).toBeVisible();
    // Data left by an older version of the app, which did not record whose it was.
    await page.evaluate(() => localStorage.setItem('studyFlowData', JSON.stringify({ subjects: [{ id: 'x', name: 'Leftover course', examDate: '2030-01-01', priority: 5 }] })));
    await register(page);
    await page.getByRole('button', { name: /Create Weekly Plan/ }).click();
    await page.click('#setup-form button[type=submit]');
    await expect(page.locator('#subjects-list')).toContainText('No courses yet');
});

test('a token refresh does not move the user off the current screen', async ({ page }) => {
    await register(page);
    await buildPlan(page);
    await nav(page, 'today-plan');
    await page.getByRole('button', { name: /Start/ }).first().click();
    await page.evaluate(() => supabaseClient.auth.refreshSession());
    await page.waitForTimeout(500);
    await expect(page.locator('#focus')).toBeVisible();
});

test('the focus timer follows the clock even if the tab was throttled', async ({ page }) => {
    await page.clock.install();
    await register(page);
    await buildPlan(page);
    await nav(page, 'today-plan');
    await page.getByRole('button', { name: /Start/ }).first().click();
    await page.click('#btn-timer-start');
    await page.clock.setSystemTime(new Date(await page.evaluate(() => Date.now()) + 10 * 60_000));
    await page.clock.runFor(1000);
    await expect(page.locator('#timer-display')).toHaveText(/^34:5\d$/);
});

test('a failed save is reported and can be retried', async ({ page, context }) => {
    await register(page);
    await buildPlan(page);
    const rest = '**/rest/v1/user_study_data*';
    await context.route(rest, r => r.abort());
    await page.locator('.nav-btn[data-screen="subjects"]').click();
    await page.getByRole('button', { name: /Add Course/ }).click();
    await page.fill('#subject-name', 'Offline course');
    await page.fill('#exam-date', inDays(20));
    await page.click('#subject-submit-btn');
    await expect(page.locator('#sync-banner')).toContainText('not saved');
    await context.unroute(rest);
    await page.locator('#sync-banner button').click();
    await expect(page.locator('#sync-banner')).toBeHidden();
    await page.reload();
    await nav(page, 'subjects');
    await expect(page.locator('#subjects-list')).toContainText('Offline course');
});

test('password reset asks for a new password and it works', async ({ page }) => {
    const email = await register(page);
    await page.getByRole('button', { name: /Create Weekly Plan/ }).click();
    await page.click('#setup-form button[type=submit]');
    await page.locator('.nav-logout-btn').click();
    await expect(page.locator('#auth-screen')).toBeVisible();

    await page.evaluate(() => navigate('forgot-password'));
    await page.fill('#forgot-email', email);
    await page.click('#forgot-submit-btn');
    await expect(page.locator('#forgot-success')).toBeVisible();

    let link;
    await expect.poll(async () => {
        const list = await (await fetch(`${env.MAILPIT_URL}/api/v1/search?query=${encodeURIComponent(`to:${email}`)}`)).json();
        if (!list.messages?.length) return false;
        const message = await (await fetch(`${env.MAILPIT_URL}/api/v1/message/${list.messages[0].ID}`)).json();
        link = message.Text.match(/https?:\/\/\S+\/verify\?\S+?(?=\s|\)|$)/)?.[0];
        return Boolean(link);
    }).toBe(true);

    await page.goto(link);
    await expect(page.locator('#reset-password')).toBeVisible();
    const changed = `${password}-new`;
    await page.fill('#new-password', changed);
    await page.fill('#new-password-confirm', changed);
    await page.click('#new-password-form button[type=submit]');
    await expect(page.locator('#subjects')).toBeVisible();
    await page.locator('.nav-logout-btn').click();
    await expect(page.locator('#auth-screen')).toBeVisible();
    await signIn(page, email, changed);
    await expect(page.locator('#subjects')).toBeVisible();
});

test('an expired email link explains itself', async ({ page }) => {
    await page.goto('/#error=access_denied&error_code=otp_expired&error_description=Email+link+has+expired');
    await expect(page.locator('#forgot-password')).toBeVisible();
    await expect(page.locator('#forgot-error')).toContainText('expired');
});

test('on a phone every section is reachable and nothing scrolls sideways', async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 740 });
    await register(page);
    await buildPlan(page);
    for (const screen of ['today-plan', 'weekly-plan', 'subjects', 'weak-points']) {
        await nav(page, screen);
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        expect(overflow, screen).toBeLessThanOrEqual(0);
    }
    for (const box of await page.locator('.nav-btn, .nav-logout-btn, .nav-reset-btn').evaluateAll(els => els.map(e => e.getBoundingClientRect().toJSON()))) {
        expect(box.left).toBeGreaterThanOrEqual(0);
        expect(box.right).toBeLessThanOrEqual(360);
    }
});

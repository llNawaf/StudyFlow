# StudyFlow

Give it your courses, exam dates and lecture slides, and it tells you what to study today.

Live: <https://study-flow-six-iota.vercel.app>

![Weekly plan](docs/images/weekly-plan.png)

| Today | Courses |
| --- | --- |
| ![Today's sections](docs/images/today.png) | ![Courses and chapters](docs/images/courses.png) |

| Slides are counted in the browser | On a phone |
| --- | --- |
| ![Slide analysis](docs/images/slide-analysis.png) | <img src="docs/images/phone-today.png" width="260" alt="Today view on a phone with a bottom tab bar"> |

Screenshots are from a local run with a made-up account and generated slide files.

## How the plan is built

1. A PDF or PPTX is opened in the browser only to count its pages, then split into two to four sections.
2. Each pending section gets a score from course priority, how close the exam is, chapter importance and difficulty.
3. Days are filled from the highest score down, up to the number of focus blocks your hours allow (six at most).
4. The day before an exam is reserved for revision. Nothing is scheduled after an exam, and anything that does not fit is reported instead of hidden.
5. You work through a section with a focus timer, then enter a quiz score. Below 70 (75 in A+ mode) it goes on the review list until you pass it.

The app also writes quiz and revision prompts you can paste into an AI assistant. It does not call any AI service itself.

## Structure

Plain HTML, CSS and JavaScript with no build step. Supabase provides sign-in and storage, and each account's plan is one JSON row.

```mermaid
flowchart LR
    UI[script.js: screens, timer, account] --> P[planner.js: scheduling rules]
    UI -->|sign up, sign in, password reset| A[Supabase Auth]
    UI -->|load and save one row| D[(user_study_data)]
    D --- R[Row level security: own row only]
```

`planner.js` has no DOM or network access, so its rules are tested directly in Node. The table and its policies are in [`supabase/migrations`](supabase/migrations/20260101000000_setup.sql).

## Run it locally

Needs Docker, the [Supabase CLI](https://supabase.com/docs/guides/local-development), Node 20+ and Python 3.

```bash
supabase start      # database, auth and a local mail inbox
npm install
npm start           # http://127.0.0.1:8765
```

`StudyFlowProject/config.js` points at the hosted project. To use the local stack, put the URL and publishable key from `supabase status` there. A publishable key is meant to be public; never put a secret or `service_role` key in this file.

## Tests

```bash
npm test                        # planning rules
npx playwright install chromium
npm run test:e2e                # browser journeys against the local stack
```

The browser tests cover the full study loop, password reset, a failed save, two accounts sharing one browser, the timer in a throttled tab, markup in course names, and the phone layout.

## Limitations

- The score is a heuristic. It has not been evaluated against learning outcomes.
- A plan is stored as one document, so two devices editing at once means the last save wins.
- It needs a connection; there is no offline mode.
- Libraries load from public CDNs, pinned by version and integrity hash (the PDF worker is pinned by version only).

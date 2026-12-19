# StudyFlow

![JavaScript](https://img.shields.io/badge/JavaScript-ES2020-F7DF1E?logo=javascript&logoColor=black)
![Supabase](https://img.shields.io/badge/Supabase-Auth%20%2B%20Postgres-3FCF8E?logo=supabase&logoColor=white)

A study planner for university exams. You add courses, exam dates and lecture slides; it splits each chapter into sections, schedules them across the coming days, and brings back the ones you score poorly on.

Live: <https://study-flow-six-iota.vercel.app>

![Weekly plan](docs/images/weekly-plan.png)

| Courses and chapters | Today's tasks |
| --- | --- |
| ![Courses](docs/images/courses.png) | ![Today](docs/images/today.png) |

| Slide count read from an uploaded file | Sign in |
| --- | --- |
| ![Slide analysis](docs/images/slide-analysis.png) | ![Sign in](docs/images/login.png) |

The screenshots were taken from a local run with a synthetic account and generated slide files.

## What it does

- Reads the page or slide count of a PDF or PPTX in the browser; the file is not uploaded.
- Splits a chapter into named sections and builds a day-by-day plan from the hours you have. Sections are ordered by a weighted score of course priority, exam urgency, chapter importance and difficulty.
- Runs a focus timer per section, then records a quiz score. A score below the pass mark adds the section to a weak-points review list.
- Generates study prompts you can copy into an AI assistant. The app itself calls no AI service.
- Syncs your data to your account.

## Architecture

```mermaid
flowchart LR
    B[Browser: HTML, CSS, JavaScript] -->|sign up, sign in| A[Supabase Auth]
    B -->|one JSON document per user| D[(Postgres: user_study_data)]
    D --- R[Row Level Security: auth.uid = user_id]
    B -.->|parsed locally| F[PDF / PPTX files]
```

There is no application server. Access control is done by the database policies in [`supabase_setup.sql`](StudyFlowProject/supabase_setup.sql): each user can select, insert, update and delete only their own row. I checked this on a local Supabase stack with two accounts: the second could not read, change or delete the first one's row, or insert a row in its name.

## Run it

1. Create a Supabase project and run `StudyFlowProject/supabase_setup.sql` in its SQL editor.
2. Put your project URL and publishable key at the top of `StudyFlowProject/script.js`. A publishable key is designed to be public; never put a secret or `service_role` key here.
3. Serve the folder:

```bash
cd StudyFlowProject
python3 -m http.server 8000
```

## Limitations

- No automated tests or build step; libraries load from CDNs.
- The plan is a heuristic, not a measure of how well you will remember anything.

-- Run this in your Supabase SQL Editor before using the app.

create table if not exists public.user_study_data (
    id          uuid primary key default gen_random_uuid(),
    user_id     uuid not null unique references auth.users(id) on delete cascade,
    username    text,
    data        jsonb not null default '{}',
    updated_at  timestamptz default now()
);

alter table public.user_study_data enable row level security;

create policy "select_own" on public.user_study_data
    for select using (auth.uid() = user_id);

create policy "insert_own" on public.user_study_data
    for insert with check (auth.uid() = user_id);

create policy "update_own" on public.user_study_data
    for update using (auth.uid() = user_id);

create policy "delete_own" on public.user_study_data
    for delete using (auth.uid() = user_id);

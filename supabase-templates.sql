-- My templates: database setup. Paste all of this into Supabase, SQL Editor, and press Run.
-- Run supabase-setup.sql first if you have not already. This adds one table for the templates
-- a person imports in the email writer. Each row belongs to one signed-in user. Row level
-- security stops anyone from reading or changing another user's rows.
-- data holds {name, subject, body}.

create table if not exists public.user_templates (
  id uuid not null,
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  data jsonb not null,
  updated_at timestamptz not null default now(),
  primary key (user_id, id),
  constraint user_template_size_limit check (octet_length(data::text) < 100000)
);

alter table public.user_templates enable row level security;

drop policy if exists "Users read their own templates" on public.user_templates;
drop policy if exists "Users add their own templates" on public.user_templates;
drop policy if exists "Users change their own templates" on public.user_templates;
drop policy if exists "Users delete their own templates" on public.user_templates;

create policy "Users read their own templates" on public.user_templates
  for select to authenticated using ((select auth.uid()) = user_id);

create policy "Users add their own templates" on public.user_templates
  for insert to authenticated with check ((select auth.uid()) = user_id);

create policy "Users change their own templates" on public.user_templates
  for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

create policy "Users delete their own templates" on public.user_templates
  for delete to authenticated using ((select auth.uid()) = user_id);

-- Signed-in users may use the table (the policies above still limit them to their own rows).
-- Visitors who are not signed in get no access at all.
grant select, insert, update, delete on public.user_templates to authenticated;
revoke all on public.user_templates from anon;

-- "Delete my account" already removes these rows, because user_id references
-- auth.users with "on delete cascade".

-- Migration:  0080_status_music
-- Why:        A shop can put music under an update (status), like WhatsApp. The music comes from a small built-in library of
--             original, royalty-free clips that ships with the app (medris-frontend/public/music/<id>.mp3); the update only
--             remembers which clip was chosen.
-- Changes:    vendor_statuses.music_id (text, optional, the clip's short name such as 'afro-1'; letters, digits and dashes only).
--             The shop can change it on its own update (the edit guard from 0071 already allows everything except the fixed columns).
-- Applying:   run once by the engineer on production after review (after 0068 and 0071). Safe to re-run. Until it is applied the app
--             still works: updates are posted and shown without music.
--             Rollback: alter table public.vendor_statuses drop constraint vendor_statuses_music_id_check, drop column music_id.

alter table public.vendor_statuses add column if not exists music_id text;
alter table public.vendor_statuses drop constraint if exists vendor_statuses_music_id_check;
alter table public.vendor_statuses add constraint vendor_statuses_music_id_check
  check (music_id is null or music_id ~ '^[a-z0-9][a-z0-9-]{0,39}$');

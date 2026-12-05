-- =============================================================================
-- 0081  "Unread messages / orders not completed" push reminders: every 5 hours, not every minute
-- Why:        People were being nudged far too often. Vendors who are simply waiting to deliver, and buyers who
--             have not replied yet, now get at most one reminder push every 5 hours.
-- Changes:    reschedules the pg_cron job 'bg-reminders' from every minute to minute 0 of every 5th hour.
-- Roll back:  select cron.schedule('bg-reminders', '* * * * *', 'select public.send_background_reminders()');
-- Approved:   NOT YET. Needs the founder's approval before it is applied to production
--             (docs/DATABASE.md section 3: npm run db:migrate -w medris-backend -- --apply --confirm <host> --only 0081).
--
-- Runs in one transaction with its tracking row. Do not add BEGIN/COMMIT.
-- Once merged, never edit this file: put further changes in a new migration.
-- =============================================================================

do $$
begin
  if to_regprocedure('cron.schedule(text,text,text)') is not null then
    perform cron.schedule('bg-reminders', '0 */5 * * *', 'select public.send_background_reminders()');
  end if;
end $$;

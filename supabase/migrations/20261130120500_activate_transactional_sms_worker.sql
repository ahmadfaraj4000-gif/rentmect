begin;
do $$
declare worker_id bigint;
begin
  select jobid into strict worker_id from cron.job
  where jobname='rentmect-return-due-sms-reminders' and schedule='*/5 * * * *'
    and command like '%/functions/v1/send-rental-due-reminders%';
  perform cron.alter_job(worker_id, active := true);
end $$;
commit;

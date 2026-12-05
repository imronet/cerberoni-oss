-- Read-only. Fill in the fields you know to locate the existing account.
with expected as (
  select null::uuid as previous_admin_id, ''::text as google_email
)
select u.id, u.email, u.email_confirmed_at,
  coalesce(u.id = e.previous_admin_id, false) as previous_admin
from auth.users u cross join expected e
where u.id = e.previous_admin_id
   or lower(u.email) = lower(trim(e.google_email));

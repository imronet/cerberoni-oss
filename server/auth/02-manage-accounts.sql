-- Reference recipes for the SQL Editor. Replace the example email first.
-- Run only the recipe you intend to use, not this entire file.

-- 1. Authorize a guest and permit searching and requesting through Seerr.
begin;
insert into homelab_private.accounts (email)
values ('persona@example.com') on conflict do nothing;
insert into homelab_private.permissions (email, app, operation) values
  ('persona@example.com', 'seerr', 'search'),
  ('persona@example.com', 'seerr', 'request')
on conflict do nothing;
commit;

-- 2. Allow reading the movie library, without deleting anything.
insert into homelab_private.permissions (email, app, operation)
values ('persona@example.com', 'radarr', 'read') on conflict do nothing;

-- 3. Revoke permission to request new content; searching remains allowed.
delete from homelab_private.permissions
where email = 'persona@example.com' and app = 'seerr' and operation = 'request';

-- 4. Disable an account, including already authenticated sessions and queued jobs.
update homelab_private.accounts set enabled = false where email = 'persona@example.com';

-- 5. List account settings and granted operations.
select a.email, a.enabled, a.is_admin, p.app, p.operation
from homelab_private.accounts a
left join homelab_private.permissions p on p.email = a.email
order by a.email, p.app, p.operation;

-- 6. List the available operations. Administrators receive this catalog in full.
select app, operation from homelab_private.operations order by app, operation;

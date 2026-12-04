-- Who may make a login role a member of `studio_app`: since PostgreSQL 16, only those with admin on it, which only its
-- creator has (the stack's migration role, as it was when the application_role migration ran). A clone of the
-- database (apps/studio/infrastructure, `cloneOf`) brings `studio_app` along but makes migration roles of its own,
-- which then could not grant it to the clone's application role. PlanetScale's `postgres` role, which every migration
-- role inherits, holds admin on it instead, so whichever migration role a branch has can. Locally there is no
-- `postgres` role, and the superuser needs nothing.
do $$
begin
  if exists (select from pg_catalog.pg_roles where rolname = 'postgres') then
    grant studio_app to postgres with admin option;
  end if;
end
$$;

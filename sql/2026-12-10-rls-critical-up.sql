-- Critical RLS fixes (audit 2026-12-10: BUG-001, BUG-004, BUG-005).
-- NON-DESTRUCTIVE: touches policies and one helper function only, never rows.
-- Reverse with 2026-12-10-rls-critical-down.sql.
--
-- ORDER MATTERS: deploy the application commit first (bookTraining inserts the booking
-- with the service role; employee lists read names with the service role). If this runs
-- before that commit is live, clients cannot book trainings until the deploy finishes.
--
-- Run in Supabase → SQL editor as one batch. The last statement lists the policies that
-- remain on the touched tables so the result can be checked.

BEGIN;

-- ---------------------------------------------------------------------------
-- 0. Helper: is the caller staff (admin, employee or trainer)?
--    SECURITY DEFINER so the policy on profiles can call it without recursion,
--    same pattern as is_admin().
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.is_staff() RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path = public
    AS $$
  select exists (
    select 1 from public.profiles
    where id = auth.uid()
      and role in ('admin', 'employee', 'trainer')
  );
$$;

REVOKE ALL ON FUNCTION public.is_staff() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.is_staff() TO anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 1. profiles (BUG-001): the whole table was readable by anyone holding the public
--    anon key ("Public profiles are viewable by everyone", USING (true)) and by every
--    signed-in client ("Authenticated can view profiles").
--    Drop every SELECT policy that has no real condition, whatever its name, then
--    allow: own row, and all rows for staff.
-- ---------------------------------------------------------------------------
DO $$
DECLARE p record;
BEGIN
    FOR p IN
        SELECT policyname FROM pg_policies
        WHERE schemaname = 'public' AND tablename = 'profiles' AND cmd = 'SELECT'
          AND qual IN ('true', '(auth.role() = ''authenticated''::text)')
    LOOP
        EXECUTE format('DROP POLICY %I ON public.profiles', p.policyname);
        RAISE NOTICE 'profiles: dropped policy %', p.policyname;
    END LOOP;
END $$;

DROP POLICY IF EXISTS "Users can view own profile" ON public.profiles;
CREATE POLICY "Users can view own profile"
    ON public.profiles
    FOR SELECT
    USING (auth.uid() = id);

DROP POLICY IF EXISTS "Staff can view all profiles" ON public.profiles;
CREATE POLICY "Staff can view all profiles"
    ON public.profiles
    FOR SELECT
    USING (public.is_staff());

-- ---------------------------------------------------------------------------
-- 2. employees / cosmetic_services / employee_services / employee_availability
--    (BUG-004): INSERT/UPDATE/DELETE were open to every signed-in user.
--    Drop every write policy whose only condition is "is authenticated".
--    Kept as they are: public SELECT policies, "Admins can do everything on services",
--    the employees' own-service policies and "Employees can manage own availability".
--    Admins get explicit policies where none existed.
-- ---------------------------------------------------------------------------
DO $$
DECLARE p record;
BEGIN
    FOR p IN
        SELECT tablename, policyname FROM pg_policies
        WHERE schemaname = 'public'
          AND tablename IN ('employees', 'cosmetic_services', 'employee_services', 'employee_availability')
          AND cmd IN ('INSERT', 'UPDATE', 'DELETE', 'ALL')
          AND coalesce(qual, with_check) = '(auth.role() = ''authenticated''::text)'
          AND coalesce(with_check, qual) = '(auth.role() = ''authenticated''::text)'
    LOOP
        EXECUTE format('DROP POLICY %I ON public.%I', p.policyname, p.tablename);
        RAISE NOTICE '%: dropped policy %', p.tablename, p.policyname;
    END LOOP;
END $$;

DROP POLICY IF EXISTS "Admins manage employees" ON public.employees;
CREATE POLICY "Admins manage employees"
    ON public.employees
    FOR ALL
    USING (public.is_admin())
    WITH CHECK (public.is_admin());

DROP POLICY IF EXISTS "Admins manage cosmetic services" ON public.cosmetic_services;
CREATE POLICY "Admins manage cosmetic services"
    ON public.cosmetic_services
    FOR ALL
    USING (public.is_admin())
    WITH CHECK (public.is_admin());

DROP POLICY IF EXISTS "Admins manage employee services" ON public.employee_services;
CREATE POLICY "Admins manage employee services"
    ON public.employee_services
    FOR ALL
    USING (public.is_admin())
    WITH CHECK (public.is_admin());

DROP POLICY IF EXISTS "Admins manage employee availability" ON public.employee_availability;
CREATE POLICY "Admins manage employee availability"
    ON public.employee_availability
    FOR ALL
    USING (public.is_admin())
    WITH CHECK (public.is_admin());

-- ---------------------------------------------------------------------------
-- 3. bookings (BUG-005): clients could INSERT / UPDATE / DELETE their own rows through
--    the REST API, i.e. book without paying an entry. All writes now come from server
--    actions with the service role. SELECT policies are left untouched.
-- ---------------------------------------------------------------------------
DO $$
DECLARE p record;
BEGIN
    FOR p IN
        SELECT policyname FROM pg_policies
        WHERE schemaname = 'public' AND tablename = 'bookings'
          AND cmd IN ('INSERT', 'UPDATE', 'DELETE')
          AND coalesce(qual, with_check) = '(auth.uid() = user_id)'
          AND coalesce(with_check, qual) = '(auth.uid() = user_id)'
    LOOP
        EXECUTE format('DROP POLICY %I ON public.bookings', p.policyname);
        RAISE NOTICE 'bookings: dropped policy %', p.policyname;
    END LOOP;
END $$;

COMMIT;

-- ---------------------------------------------------------------------------
-- Check: what is left on the touched tables. Expected:
--   profiles  SELECT → only "Users can view own profile" and "Staff can view all profiles"
--   bookings  → no INSERT/UPDATE/DELETE policy for clients (admin ones may stay)
--   the four cosmetics tables → no write policy with qual "auth.role() = 'authenticated'"
-- ---------------------------------------------------------------------------
SELECT tablename, cmd, policyname, qual, with_check
FROM pg_policies
WHERE schemaname = 'public'
  AND tablename IN ('profiles', 'bookings', 'employees', 'cosmetic_services', 'employee_services', 'employee_availability')
ORDER BY tablename, cmd, policyname;

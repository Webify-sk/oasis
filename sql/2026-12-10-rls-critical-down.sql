-- Reverses 2026-12-10-rls-critical-up.sql: restores the policies as they were in the
-- schema dump of 2026-03-03. Touches policies only, never rows.
-- WARNING: this re-opens the holes the up file closed (public profiles, free bookings
-- through the API, client writes to staff tables). Use only if the up file broke something.

BEGIN;

-- 1. profiles
DROP POLICY IF EXISTS "Users can view own profile" ON public.profiles;
DROP POLICY IF EXISTS "Staff can view all profiles" ON public.profiles;

DROP POLICY IF EXISTS "Public profiles are viewable by everyone." ON public.profiles;
CREATE POLICY "Public profiles are viewable by everyone." ON public.profiles FOR SELECT USING (true);

DROP POLICY IF EXISTS "Authenticated can view profiles" ON public.profiles;
CREATE POLICY "Authenticated can view profiles" ON public.profiles FOR SELECT USING (auth.role() = 'authenticated');

-- 2. cosmetics tables
DROP POLICY IF EXISTS "Admins manage employees" ON public.employees;
DROP POLICY IF EXISTS "Admins manage cosmetic services" ON public.cosmetic_services;
DROP POLICY IF EXISTS "Admins manage employee services" ON public.employee_services;
DROP POLICY IF EXISTS "Admins manage employee availability" ON public.employee_availability;

DROP POLICY IF EXISTS "Authenticated users can insert employees" ON public.employees;
CREATE POLICY "Authenticated users can insert employees" ON public.employees FOR INSERT WITH CHECK (auth.role() = 'authenticated');
DROP POLICY IF EXISTS "Authenticated users can update employees" ON public.employees;
CREATE POLICY "Authenticated users can update employees" ON public.employees FOR UPDATE USING (auth.role() = 'authenticated');
DROP POLICY IF EXISTS "Authenticated users can delete employees" ON public.employees;
CREATE POLICY "Authenticated users can delete employees" ON public.employees FOR DELETE USING (auth.role() = 'authenticated');

DROP POLICY IF EXISTS "Authenticated users can insert services" ON public.cosmetic_services;
CREATE POLICY "Authenticated users can insert services" ON public.cosmetic_services FOR INSERT WITH CHECK (auth.role() = 'authenticated');
DROP POLICY IF EXISTS "Authenticated users can update services" ON public.cosmetic_services;
CREATE POLICY "Authenticated users can update services" ON public.cosmetic_services FOR UPDATE USING (auth.role() = 'authenticated');
DROP POLICY IF EXISTS "Authenticated users can delete services" ON public.cosmetic_services;
CREATE POLICY "Authenticated users can delete services" ON public.cosmetic_services FOR DELETE USING (auth.role() = 'authenticated');

DROP POLICY IF EXISTS "Authenticated users can insert employee_services" ON public.employee_services;
CREATE POLICY "Authenticated users can insert employee_services" ON public.employee_services FOR INSERT WITH CHECK (auth.role() = 'authenticated');
DROP POLICY IF EXISTS "Authenticated users can delete employee_services" ON public.employee_services;
CREATE POLICY "Authenticated users can delete employee_services" ON public.employee_services FOR DELETE USING (auth.role() = 'authenticated');

DROP POLICY IF EXISTS "Authenticated users can insert availability" ON public.employee_availability;
CREATE POLICY "Authenticated users can insert availability" ON public.employee_availability FOR INSERT WITH CHECK (auth.role() = 'authenticated');
DROP POLICY IF EXISTS "Authenticated users can update availability" ON public.employee_availability;
CREATE POLICY "Authenticated users can update availability" ON public.employee_availability FOR UPDATE USING (auth.role() = 'authenticated');
DROP POLICY IF EXISTS "Authenticated users can delete availability" ON public.employee_availability;
CREATE POLICY "Authenticated users can delete availability" ON public.employee_availability FOR DELETE USING (auth.role() = 'authenticated');

-- 3. bookings
DROP POLICY IF EXISTS "Users can insert their own bookings" ON public.bookings;
CREATE POLICY "Users can insert their own bookings" ON public.bookings FOR INSERT WITH CHECK (auth.uid() = user_id);
DROP POLICY IF EXISTS "Users can update their own bookings" ON public.bookings;
CREATE POLICY "Users can update their own bookings" ON public.bookings FOR UPDATE USING (auth.uid() = user_id);
DROP POLICY IF EXISTS "Users can delete their own bookings" ON public.bookings;
CREATE POLICY "Users can delete their own bookings" ON public.bookings FOR DELETE USING (auth.uid() = user_id);

DROP FUNCTION IF EXISTS public.is_staff();

COMMIT;

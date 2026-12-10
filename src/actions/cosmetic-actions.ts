'use server'

import { createClient } from '@/utils/supabase/server'
import { revalidatePath } from 'next/cache'
import { unstable_noStore as noStore } from 'next/cache';
import { fetchAll } from '@/utils/supabase/fetch-all';
import { redirect } from 'next/navigation'
import { requireAdmin, requireEmployeeOrAdmin } from '@/utils/check-role'
import { sendEmail } from '@/utils/email'
import { getEmailTemplate } from '@/utils/email-template'
import { format } from 'date-fns'
import { sk } from 'date-fns/locale'

// --- Services ---

// Client-supplied text (names, notes) is interpolated into staff e-mails as HTML.
function esc(value: unknown): string {
    return String(value ?? '').replace(/[&<>"']/g, c => (
        { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' } as Record<string, string>
    )[c]);
}

export async function getCosmeticServices() {
    // Public/Client view - fetch ALL active services
    const supabase = await createClient()
    const { data, error } = await supabase
        .from('cosmetic_services')
        .select('*')
        .eq('is_active', true) // Clients usually only see active? Or maybe all for listing?
        // Original didn't filter active, but usually for booking we want active.
        // Let's keep it consistent with original for now but add a comment.
        .order('category')
        .order('display_order', { ascending: true })
        .order('created_at', { ascending: false })

    if (error) {
        console.error('Error fetching services:', error)
        return []
    }
    return data
}

export async function getManagedServices() {
    // Admin/Employee Management view
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()

    if (!user) return [];

    const { data: profile } = await supabase.from('profiles').select('role').eq('id', user.id).single();

    let query = supabase.from('cosmetic_services').select('*')
        .order('category')
        .order('display_order', { ascending: true })
        .order('created_at', { ascending: false });

    if (profile?.role === 'employee') {
        const { data: emp } = await supabase.from('employees').select('id').eq('profile_id', user.id).single();
        if (emp) {
            // Select services where id is in the list of services assigned to this employee
            query = supabase.from('cosmetic_services')
                .select('*, employee_services!inner(employee_id)')
                .eq('employee_services.employee_id', emp.id)
                .order('category')
                .order('display_order', { ascending: true })
                .order('created_at', { ascending: false });
        } else {
            // Employee profile but no employee record?
            return [];
        }
    }
    // If Admin, return all (no filter)

    const { data, error } = await query;

    if (error) {
        console.error('Error fetching managed services:', error)
        return []
    }
    return data
}

export async function createCosmeticService(prevState: any, formData: FormData) {
    await requireAdmin();
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()

    // Determine owner (Optional: admins creating for specific employee? 
    // Or just global? Original logic linked to employee if creator was employee.
    // If Admin creates, owner might be null or we need to select owner.
    // For now, let's leave owner_id as null or whatever logic existed, but restricted to Admin.)
    let owner_id = null;

    // ... logic ...

    const title = formData.get('title') as string
    const description = formData.get('description') as string
    const duration = parseInt(formData.get('duration_minutes') as string)
    const price = parseFloat(formData.get('price') as string)
    const category = formData.get('category') as string || 'beauty'
    const machine_id = (formData.get('machine_id') as string)?.trim() || null
    let display_order = parseInt(formData.get('display_order') as string)
    if (isNaN(display_order)) display_order = 0;

    const { error } = await supabase
        .from('cosmetic_services')
        .insert({
            title,
            description,
            duration_minutes: duration,
            price,
            category,
            machine_id,
            display_order,
            is_active: true,
            owner_id // Link to employee
        })

    if (error) {
        console.error('Error creating service:', error)
        return { error: 'Failed to create service' }
    }

    revalidatePath('/admin/cosmetics/services');
    revalidatePath('/dashboard/cosmetics/services');
    revalidatePath('/dashboard/cosmetics'); // In case stats depend on it
    redirect('/admin/cosmetics/services');
}

export async function updateCosmeticService(id: string, prevState: any, formData: FormData) {
    await requireAdmin();
    const supabase = await createClient()

    const title = formData.get('title') as string
    const description = formData.get('description') as string
    const duration = parseInt(formData.get('duration_minutes') as string)
    const price = parseFloat(formData.get('price') as string)
    const is_active = formData.get('is_active') === 'on'
    const category = formData.get('category') as string || 'beauty'
    const machine_id = (formData.get('machine_id') as string)?.trim() || null
    let display_order = parseInt(formData.get('display_order') as string)
    if (isNaN(display_order)) display_order = 0;

    const { error } = await supabase
        .from('cosmetic_services')
        .update({
            title,
            description,
            duration_minutes: duration,
            price,
            category,
            machine_id,
            display_order,
            is_active
        })
        .eq('id', id)

    if (error) {
        console.error('Error updating service:', error)
        return { error: 'Failed to update service' }
    }

    revalidatePath('/admin/cosmetics/services');
    revalidatePath('/dashboard/cosmetics/services');
    revalidatePath('/dashboard/cosmetics');
    redirect('/admin/cosmetics/services');
}

export async function reorderCosmeticServices(updates: { id: string; display_order: number }[]) {
    await requireAdmin();
    const supabase = await createClient()

    // Supabase JS doesn't have a direct mass update, so we do it in a loop
    // For small number of services, this is fine
    for (const update of updates) {
        const { error } = await supabase
            .from('cosmetic_services')
            .update({ display_order: update.display_order })
            .eq('id', update.id);

        if (error) {
            console.error('Error reordering service', update.id, ':', error);
            return { error: 'Failed to reorder services' };
        }
    }

    revalidatePath('/admin/cosmetics/services');
    revalidatePath('/dashboard/cosmetics/services');
    revalidatePath('/dashboard/cosmetics');
    return { success: true };
}

export async function deleteCosmeticService(id: string) {
    await requireAdmin();
    const supabase = await createClient()

    // 1. Delete associated appointments
    const { error: appointmentError } = await supabase
        .from('cosmetic_appointments')
        .delete()
        .eq('service_id', id);

    if (appointmentError) {
        console.error('Error deleting service appointments:', appointmentError);
        return { error: 'Failed to delete associated appointments' };
    }

    // 2. Delete associated employee services (links)
    const { error: linkError } = await supabase
        .from('employee_services')
        .delete()
        .eq('service_id', id);

    if (linkError) {
        console.error('Error deleting employee service links:', linkError);
        return { error: 'Failed to delete employee service links' };
    }

    // 3. Delete the service
    const { error } = await supabase
        .from('cosmetic_services')
        .delete()
        .eq('id', id)

    if (error) {
        console.error('Error deleting service:', error)
        return { error: 'Failed to delete service' }
    }

    revalidatePath('/admin/cosmetics/services');
    revalidatePath('/dashboard/cosmetics/services');
    revalidatePath('/dashboard/cosmetics');
    return { success: true };
}

// --- Employees ---

export async function getEmployees() {
    // Service role: the employee's display name comes from her profile, and profiles
    // are no longer readable by clients or anonymous visitors (RLS).
    const { createAdminClient } = await import('@/utils/supabase/admin');
    const supabase = createAdminClient();
    const { data, error } = await supabase
        .from('employees')
        .select(`
            *,
            profiles(full_name),
            employee_services(service_id)
        `)
        .order('name', { ascending: true })

    if (error) {
        console.error('Error fetching employees:', error)
        return []
    }

    // Map to flatten the structure and prioritize profile name
    return data.map(emp => ({
        ...emp,
        name: emp.profiles?.full_name || emp.name,
        service_ids: emp.employee_services?.map((es: any) => es.service_id) || []
    }));
}

export async function getEmployeesForService(serviceId: string) {
    // Service role: the employee's display name comes from her profile, and profiles
    // are no longer readable by clients or anonymous visitors (RLS).
    const { createAdminClient } = await import('@/utils/supabase/admin');
    const supabase = createAdminClient();

    // Query employees who have an entry in employee_services for this serviceId
    const { data, error } = await supabase
        .from('employees')
        .select(`
            id, name, color, bio,
            employee_services!inner(service_id),
            profiles(full_name)
        `)
        .eq('employee_services.service_id', serviceId)
        .eq('is_active', true) // Only active employees
        .order('name')

    if (error) {
        console.error('Error fetching employees for service:', error)
        return []
    }

    // Map to simple employee object (remove the join structure)
    return data.map(emp => ({
        id: emp.id,
        name: (Array.isArray(emp.profiles) ? emp.profiles[0]?.full_name : (emp.profiles as any)?.full_name) || emp.name,
        color: emp.color,
        bio: emp.bio
    }))
}

// Add at top imports if not present, but for replace_file_content we focus on the function block.
// We need to import createAdminClient. I'll add the import via a separate edit or assume it needs to be added.
// Wait, replace_file_content replaces a block. I can't easily add import at top if I target the function.
// I'll update the function to dynamic import or assume I need to do a multi-edit.
// Let's do dynamic import inside function or use a separate tool call to add import at top.
// Actually, `createAdminClient` is used in `users/actions.ts`.
// I will rewrite `createEmployee` completely.

export async function createEmployee(formData: FormData) {
    await requireAdmin();
    // Dynamic import to avoid messing with top-level imports if possible, or just add it.
    // Ideally adding top level is better. But I'll use dynamic for safety in this tool call.
    const { createAdminClient } = await import('@/utils/supabase/admin');

    const supabaseAdmin = createAdminClient();
    const supabase = await createClient(); // For other checks if needed

    const name = formData.get('name') as string;
    const bio = formData.get('bio') as string;
    const color = formData.get('color') as string || '#5E715D';
    const email = formData.get('email') as string;
    const password = formData.get('password') as string;

    if (!email || !password) {
        // Fallback for legacy calls or missing data? 
        // But UI now requires it.
        // If missing, maybe just create unlinked employee? No, user explicitly asked for login.
        return { error: 'Email and Password are required.' };
    }

    // 1. Create Auth User
    const { data: { user }, error: authError } = await supabaseAdmin.auth.admin.createUser({
        email,
        password,
        email_confirm: true,
        user_metadata: { full_name: name }
    });

    if (authError) {
        console.error('Auth create error:', authError);
        return { error: 'Failed to create user: ' + authError.message };
    }

    if (!user) return { error: 'User creation failed unexpected' };

    // 2. Update Profile & Set Role
    // Profile should exist after trigger, we update it.
    const { error: profileError } = await supabaseAdmin
        .from('profiles')
        .update({
            full_name: name,
            role: 'employee',
            email_verified: true, // We auto-verify since admin created it
            updated_at: new Date().toISOString()
        })
        .eq('id', user.id);

    if (profileError) {
        console.error('Profile update error:', profileError);
        // Continue anyway, try to create employee record
    }

    // 3. Create Employee Record linked to Profile
    const { data: employee, error } = await supabase
        .from('employees')
        .insert({
            name,
            bio,
            color,
            is_active: true,
            email: email,
            profile_id: user.id // Link to Auth User
        })
        .select()
        .single();

    if (error) {
        console.error('Error creating employee record:', error);
        return { error: 'Failed to create employee record' };
    }

    // 4. Send Welcome Email
    try {
        const baseUrl = process.env.NEXT_PUBLIC_BASE_URL || 'https://profil.oasislounge.sk';

        const html = getEmailTemplate(
            'Vitajte v tíme Oasis Lounge',
            `
            <p>Dobrý deň ${name},</p>
            <p>bol vám vytvorený zamestnanecký účet v <strong>Oasis Lounge</strong>.</p>
            
            <div style="background-color: #f9f9f9; padding: 15px; border-radius: 8px; margin: 20px 0;">
                <p style="margin: 0; font-weight: bold;">Prihlasovacie údaje:</p>
                <p style="margin: 5px 0 0 0;">Email: ${email}</p>
                <p style="margin: 5px 0 0 0; font-size: 0.9em; color: #666;">(Heslo vám bolo nastavené administrátorom)</p>
            </div>

            <p>Do svojho profilu sa môžete prihlásiť na tejto adrese:</p>
            <p style="text-align: center; margin: 20px 0;">
                <a href="${baseUrl}" style="background-color: #5E715D; color: white; padding: 10px 20px; text-decoration: none; border-radius: 5px; font-weight: bold;">Prejsť na prihlásenie</a>
            </p>
            `
        );

        await sendEmail({
            to: email,
            subject: 'Vitajte v tíme Oasis Lounge - Vytvorenie účtu',
            html: html
        });
        console.log('Welcome email sent to:', email);
    } catch (mailError) {
        console.error('Failed to send welcome email:', mailError);
        // Ensure we still return success even if email fails, but log it.
        // Or maybe return a warning? For now just log.
    }

    revalidatePath('/dashboard/cosmetics/staff');
    return { success: true, id: employee.id };
}

export async function updateEmployee(id: string, formData: FormData) {
    await requireAdmin();
    const supabase = await createClient()

    const name = formData.get('name') as string
    const bio = formData.get('bio') as string
    const color = formData.get('color') as string
    const is_active = formData.get('is_active') === 'on'

    const { error } = await supabase
        .from('employees')
        .update({
            name,
            bio,
            color,
            is_active
        })
        .eq('id', id)

    if (error) {
        console.error('Error updating employee:', error)
        return { error: 'Failed to update employee' }
    }

    revalidatePath('/dashboard/cosmetics/staff')
    return { success: true }
}

export async function getEmployeeServices(employeeId: string) {
    const supabase = await createClient()
    const { data, error } = await supabase
        .from('employee_services')
        .select('service_id')
        .eq('employee_id', employeeId)

    if (error) {
        console.error('Error fetching employee services:', error)
        return []
    }
    return data.map(item => item.service_id)
}

export async function updateEmployeeServices(employeeId: string, serviceIds: string[]) {
    await requireAdmin();
    const supabase = await createClient()

    // 1. Delete existing links
    const { error: deleteError } = await supabase
        .from('employee_services')
        .delete()
        .eq('employee_id', employeeId)

    if (deleteError) {
        console.error('Error deleting old services:', deleteError)
        return { error: 'Failed to update services' }
    }

    // 2. Insert new links
    if (serviceIds.length > 0) {
        const inserts = serviceIds.map(sid => ({
            employee_id: employeeId,
            service_id: sid
        }))

        const { error: insertError } = await supabase
            .from('employee_services')
            .insert(inserts)

        if (insertError) {
            console.error('Error inserting new services:', insertError)
            return { error: 'Failed to update services' }
        }
    }

    revalidatePath('/dashboard/cosmetics/staff')
    return { success: true }
}

// The same collision rule the client booking uses: the employee's own appointments and
// any appointment on a service that shares this service's device, both with the 15-min
// clean-up buffer. Staff paths used to check raw adjacency on the employee only.
async function hasEmployeeOrDeviceConflict(
    supabase: any,
    employeeId: string,
    serviceId: string,
    startISO: string,
    endISO: string,
    excludeId?: string
): Promise<boolean> {
    const { data: service } = await supabase
        .from('cosmetic_services')
        .select('machine_id')
        .eq('id', serviceId)
        .single();

    let sharedServiceIds: string[] = [];
    if (service?.machine_id) {
        const { data: shared } = await supabase
            .from('cosmetic_services')
            .select('id')
            .eq('machine_id', service.machine_id);
        if (shared) sharedServiceIds = shared.map((x: any) => x.id);
    }

    const bufferedStart = new Date(new Date(startISO).getTime() - 15 * 60000).toISOString();
    const bufferedEnd = new Date(new Date(endISO).getTime() + 15 * 60000).toISOString();

    let q = supabase
        .from('cosmetic_appointments')
        .select('id')
        .lt('start_time', bufferedEnd)
        .gt('end_time', bufferedStart)
        .neq('status', 'cancelled');
    if (excludeId) q = q.neq('id', excludeId);
    if (sharedServiceIds.length > 0) {
        q = q.or(`employee_id.eq.${employeeId},service_id.in.(${sharedServiceIds.join(',')})`);
    } else {
        q = q.eq('employee_id', employeeId);
    }

    const { data } = await q;
    return !!(data && data.length > 0);
}

// All non-cancelled appointments overlapping a window (with the 15-min clean-up buffer),
// regardless of employee or device — this is what decides whether a room is free.
async function fetchRoomOccupancy(
    supabase: any,
    startISO: string,
    endISO: string,
    excludeId?: string
): Promise<{ start_time: string; end_time: string }[]> {
    const { ROOM_BUFFER_MS } = await import('@/utils/rooms');
    const from = new Date(new Date(startISO).getTime() - ROOM_BUFFER_MS).toISOString();
    const to = new Date(new Date(endISO).getTime() + ROOM_BUFFER_MS).toISOString();

    let q = supabase
        .from('cosmetic_appointments')
        .select('start_time, end_time')
        .lt('start_time', to)
        .gt('end_time', from)
        .neq('status', 'cancelled');
    if (excludeId) q = q.neq('id', excludeId);

    const { data } = await q;
    return data || [];
}

// Returns a message when the employee has a day off / vacation (or blocked hours) that
// overlaps the given window, otherwise null. Times are compared in Bratislava local time,
// the same way the exceptions are entered in the admin.
async function findEmployeeUnavailability(
    supabase: any,
    employeeId: string,
    start: Date,
    end: Date
): Promise<string | null> {
    const { formatInTimeZone } = await import('date-fns-tz');
    const tz = 'Europe/Bratislava';
    const day = formatInTimeZone(start, tz, 'yyyy-MM-dd');
    const startMin = toMinutes(formatInTimeZone(start, tz, 'HH:mm'));
    const endMin = formatInTimeZone(end, tz, 'yyyy-MM-dd') === day
        ? toMinutes(formatInTimeZone(end, tz, 'HH:mm'))
        : 24 * 60;

    const { data: exceptions } = await supabase
        .from('employee_availability_exceptions')
        .select('exception_date, end_date, start_time, end_time')
        .eq('employee_id', employeeId)
        .eq('is_available', false)
        .lte('exception_date', day);

    const hit = (exceptions || []).find((e: any) => {
        const last = e.end_date || e.exception_date;
        if (day < e.exception_date || day > last) return false;
        if (!e.start_time || !e.end_time) return true; // whole day off
        return startMin < toMinutes(e.end_time) && endMin > toMinutes(e.start_time);
    });
    if (!hit) return null;

    const fmt = (d: string) => d.split('-').reverse().map(Number).slice(0, 2).join('. ') + '.';
    const range = hit.end_date && hit.end_date !== hit.exception_date
        ? `${fmt(hit.exception_date)} – ${fmt(hit.end_date)}`
        : fmt(hit.exception_date);
    const hours = hit.start_time && hit.end_time
        ? ` od ${hit.start_time.slice(0, 5)} do ${hit.end_time.slice(0, 5)}`
        : '';
    return `Zamestnankyňa má v tomto čase nahlásené voľno / dovolenku (${range}${hours}). Vyberte iný termín alebo inú zamestnankyňu.`;
}

function toMinutes(hhmm: string) {
    const [h, m] = hhmm.split(':').map(Number);
    return h * 60 + m;
}

// Check for conflicting appointments
export async function checkConflictingAppointments(employeeId: string, date: string, startTime?: string, endTime?: string, endDate?: string) {
    const supabase = await createClient();

    let query = supabase
        .from('cosmetic_appointments')
        .select('id, start_time, end_time, status, cosmetic_services(title)', { count: 'exact' })
        .eq('employee_id', employeeId)
        .in('status', ['pending', 'confirmed']); // Only active appointments

    if (startTime && endTime) {
        // Check overlap for partial day
        // We convert to real UTC date to apply the 15-minute gap correctly
        const { getRealUtcDate } = await import('@/utils/booking-logic');
        const exceptionStartUTC = getRealUtcDate(`${date}T${startTime}:00`);
        const exceptionEndUTC = getRealUtcDate(`${date}T${endTime}:00`);

        // Apply 15-minute gap
        const bufferedStart = new Date(exceptionStartUTC.getTime() - 15 * 60000).toISOString();
        const bufferedEnd = new Date(exceptionEndUTC.getTime() + 15 * 60000).toISOString();

        query = query
            .lt('start_time', bufferedEnd)
            .gt('end_time', bufferedStart);
    } else {
        // Full day exception - check any appointment on that day (or range)
        const dayStart = `${date}T00:00:00`;
        const dayEnd = endDate ? `${endDate}T23:59:59` : `${date}T23:59:59`;

        query = query
            .gte('start_time', dayStart)
            .lte('start_time', dayEnd);
    }

    const { data, count, error } = await query;

    if (error) {
        console.error('Error checking conflicts:', error);
        return { error: 'Failed to check conflicts', count: 0 };
    }

    return { count: count || 0, appointments: data };
}

export async function addAvailabilityException(employeeId: string, date: string, isAvailable: boolean, startTime?: string, endTime?: string, reason?: string, endDate?: string) {
    await requireEmployeeOrAdmin();
    const supabase = await createClient();

    // Verify ownership if employee
    const { data: { user } } = await supabase.auth.getUser();
    if (user) {
        const { data: profile } = await supabase.from('profiles').select('role').eq('id', user.id).single();
        if (profile?.role === 'employee') {
            const { data: emp } = await supabase.from('employees').select('id').eq('profile_id', user.id).single();
            if (!emp || emp.id !== employeeId) {
                return { error: 'Unauthorized' };
            }
        }
    }

    const { error } = await supabase.from('employee_availability_exceptions').insert({
        employee_id: employeeId,
        exception_date: date,
        end_date: endDate || null,
        is_available: isAvailable,
        start_time: startTime || null,
        end_time: endTime || null,
        reason: reason || null
    });

    if (error) {
        console.error('Error adding exception:', error);
        return { error: 'Failed to add exception' };
    }

    revalidatePath('/dashboard/cosmetics/staff');
    return { success: true };
}

export async function removeAvailabilityException(exceptionId: string) {
    await requireEmployeeOrAdmin();
    const supabase = await createClient();

    // An employee may only remove their own exceptions; admins any.
    let query = supabase.from('employee_availability_exceptions').delete().eq('id', exceptionId);
    const { data: { user } } = await supabase.auth.getUser();
    if (user) {
        const { data: profile } = await supabase.from('profiles').select('role').eq('id', user.id).single();
        if (profile?.role === 'employee') {
            const { data: emp } = await supabase.from('employees').select('id').eq('profile_id', user.id).single();
            if (!emp) return { error: 'Unauthorized' };
            query = query.eq('employee_id', emp.id);
        }
    }

    const { data: removed, error } = await query.select('id');

    if (error) {
        console.error('Error removing exception:', error);
        return { error: 'Failed to remove exception' };
    }
    if (!removed || removed.length === 0) {
        return { error: 'Výnimku sa nepodarilo odstrániť — buď neexistuje, alebo patrí inej zamestnankyni.' };
    }

    revalidatePath('/dashboard/cosmetics/staff');
    return { success: true };
}

export async function getAvailabilityExceptions(employeeId: string) {
    const supabase = await createClient();
    const { data, error } = await supabase
        .from('employee_availability_exceptions')
        .select('*')
        .eq('employee_id', employeeId)
        .or(`end_date.gte.${new Date().toISOString().split('T')[0]},exception_date.gte.${new Date().toISOString().split('T')[0]}`) // Future only (including ongoing vacations)
        .order('exception_date', { ascending: true });

    if (error) return [];
    return data;
}

// --- Availability ---

export async function getEmployeeAvailability(employeeId: string) {
    const supabase = await createClient()
    const { data, error } = await supabase
        .from('employee_availability')
        .select('*')
        .eq('employee_id', employeeId)

    if (error) {
        if (error) {
            console.error('Error fetching availability:', JSON.stringify(error, null, 2))
            return []
        }
    }
    return data
}

export async function updateWeeklyAvailability(employeeId: string, schedule: any[]) {
    await requireEmployeeOrAdmin()
    // schedule: [{ day_of_week: 0, start_time: '09:00', end_time: '17:00', is_available: true }, ...]
    const supabase = await createClient()

    // If employee, verify they are updating their own availability
    const { data: { user } } = await supabase.auth.getUser()
    if (user) { // Could be admin or employee
        const { data: profile } = await supabase.from('profiles').select('role').eq('id', user.id).single();
        if (profile?.role === 'employee') {
            // Check if employeeId matches their linked employee record
            const { data: emp } = await supabase.from('employees').select('id').eq('profile_id', user.id).single();
            if (!emp || emp.id !== employeeId) {
                return { error: 'Unauthorized: Cannot update other employee availability' };
            }
        }
    }

    console.log(`Updating availability for ${employeeId}`, schedule);

    // Insert the new week first and only then remove the old rows: delete-then-insert
    // left the employee with no working hours at all whenever the insert failed.
    const { data: oldRows } = await supabase
        .from('employee_availability')
        .select('id')
        .eq('employee_id', employeeId)
        .eq('is_recurring', true)
    const oldIds = (oldRows || []).map(r => r.id)

    // An available day must have both times — a missing one silently removes the
    // whole day from booking (the slot generator skips ranges without start/end).
    const DAY_NAMES = ['Nedeľa', 'Pondelok', 'Utorok', 'Streda', 'Štvrtok', 'Piatok', 'Sobota'];
    const timeOk = (t: any) => typeof t === 'string' && /^\d{2}:\d{2}/.test(t);
    for (const slot of schedule) {
        if (!slot.is_available) continue;
        if (!timeOk(slot.start_time) || !timeOk(slot.end_time)) {
            return { error: `${DAY_NAMES[slot.day_of_week] ?? 'Deň'}: doplňte čas od aj do.` };
        }
        if (slot.start_time.slice(0, 5) >= slot.end_time.slice(0, 5)) {
            return { error: `${DAY_NAMES[slot.day_of_week] ?? 'Deň'}: čas „do" musí byť neskôr ako čas „od".` };
        }
    }

    // 2. Insert new slots
    const inserts = schedule.map(slot => ({
        employee_id: employeeId,
        day_of_week: slot.day_of_week,
        // Convert empty strings to null or ensure valid format
        start_time: slot.start_time || null,
        end_time: slot.end_time || null,
        is_recurring: true,
        is_available: slot.is_available
    }))

    const { error: insertError } = await supabase
        .from('employee_availability')
        .insert(inserts)

    if (insertError) {
        console.error('Error inserting availability:', insertError)
        return { error: 'Failed to update availability' }
    }

    if (oldIds.length > 0) {
        const { error: deleteError } = await supabase
            .from('employee_availability')
            .delete()
            .in('id', oldIds)
        if (deleteError) {
            console.error('Error deleting old availability:', deleteError);
            return { error: 'Nové hodiny sú uložené, ale staré sa nepodarilo odstrániť — skontrolujte rozvrh.' }
        }
    }

    revalidatePath('/dashboard/cosmetics/staff') // or calendar
    return { success: true }
}

// --- Appointments ---

// Helper for booking deadline logic
function isBookingAllowed(startDate: Date): { allowed: boolean, deadlineMsg: string } {
    const formatter = new Intl.DateTimeFormat('sk-SK', {
        timeZone: 'Europe/Bratislava',
        hour: 'numeric',
        hour12: false
    });
    const hour = parseInt(formatter.format(startDate), 10);

    let hoursBefore = 3; // Default for >= 12:00
    if (hour <= 11) {
        hoursBefore = 12; // Morning sessions need 12h notice
    }

    const deadline = new Date(startDate.getTime() - (hoursBefore * 60 * 60 * 1000));
    const now = new Date();

    // Allow booking if we are before the deadline
    if (now > deadline) {
        return {
            allowed: false,
            deadlineMsg: hour <= 11 ? '12 hodín' : '3 hodiny'
        };
    }
    return { allowed: true, deadlineMsg: '' };
}

export async function createAppointmentAnyEmployee(data: {
    employee_id: string, // will be 'any', ignored
    service_id: string,
    start_time: string, // ISO string
    end_time: string,   // ISO string
    notes?: string
}) {
    const supabase = await createClient();

    // 1. Get all active employees for this service
    const { data: employees } = await supabase
        .from('employee_services')
        .select('employee_id, employees!inner(id, name, color, is_active)')
        .eq('service_id', data.service_id)
        .eq('employees.is_active', true);

    if (!employees || employees.length === 0) {
        return { success: false, error: 'Žiadny zamestnanec nie je priradený k tejto službe.' };
    }

    // Extract the Bratislava-local date/time from the ISO string to check availability.
    // Must be explicit about the timezone — the server (Vercel) runs in UTC, so relying on
    // the default locale conversion would shift the slot by 2 hours and never match.
    const { formatInTimeZone } = await import('date-fns-tz');
    const dateObj = new Date(data.start_time);
    const localDateStr = formatInTimeZone(dateObj, 'Europe/Bratislava', 'yyyy-MM-dd');
    const localTimeStr = formatInTimeZone(dateObj, 'Europe/Bratislava', 'HH:mm');

    let assignedEmployeeId: string | null = null;
    let assignedEmployeeDetails: any = null;

    // 2. Find the first employee available at this specific time
    for (const emp of employees) {
        const slots = await getAvailableSlots(emp.employee_id, data.service_id, localDateStr);
        if (slots.includes(localTimeStr)) {
            assignedEmployeeId = emp.employee_id;
            assignedEmployeeDetails = emp.employees;
            break;
        }
    }

    if (!assignedEmployeeId) {
        return { success: false, error: 'Nepodarilo sa nájsť voľného špecialistu pre tento termín. Niekto iný si ho pravdepodobne práve rezervoval.' };
    }

    // 3. Delegate to the standard createAppointment function
    const result = await createAppointment({
        ...data,
        employee_id: assignedEmployeeId
    });

    if (result.success) {
        return {
            success: true,
            assignedEmployee: assignedEmployeeDetails
        };
    }

    return result;
}

export async function createAppointment(data: {
    employee_id: string,
    service_id: string,
    start_time: string, // ISO string
    end_time: string,   // ISO string
    notes?: string
}) {
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()

    if (!user) return { error: 'Unauthorized' }

    // Fetch role
    const { data: profile } = await supabase.from('profiles').select('role').eq('id', user.id).single();

    // Check Booking Deadline
    const startObj = new Date(data.start_time);
    const { allowed, deadlineMsg } = isBookingAllowed(startObj);
    if (!allowed) {
        return { error: `Na tento termín sa už nedá objednať. (Deadline: ${deadlineMsg} vopred)` };
    }

    // Fetch details including machine_id for race condition check
    const { data: service } = await supabase
        .from('cosmetic_services')
        .select('machine_id, title, price, duration_minutes')
        .eq('id', data.service_id)
        .single();

    if (!service) return { error: 'Služba nebola nájdená.' };
    const machineId = service.machine_id;

    // Verify availability again before inserting (Race condition check).
    // Must use the service role key — RLS hides other clients' appointments from a regular user,
    // so a conflict check with the session client would silently pass and allow a double booking.
    const { createClient: createAdminClient } = await import('@supabase/supabase-js');
    const supabaseAdmin = createAdminClient(
        process.env.NEXT_PUBLIC_SUPABASE_URL || '',
        process.env.SUPABASE_SERVICE_ROLE_KEY || ''
    );

    let sharedServiceIds: string[] = [];
    if (machineId) {
        const { data: sharedServices } = await supabaseAdmin
            .from('cosmetic_services')
            .select('id')
            .eq('machine_id', machineId);
        if (sharedServices) sharedServiceIds = sharedServices.map(s => s.id);
    }

    const bufferedBaseStartObj = new Date(data.start_time);
    const endObj = new Date(data.end_time);
    const bufferedStartTime = new Date(bufferedBaseStartObj.getTime() - 15 * 60000).toISOString();
    const bufferedEndTime = new Date(endObj.getTime() + 15 * 60000).toISOString();

    let appsQuery = supabaseAdmin
        .from('cosmetic_appointments')
        .select('id')
        .lt('start_time', bufferedEndTime)
        .gt('end_time', bufferedStartTime)
        .neq('status', 'cancelled');

    if (sharedServiceIds.length > 0) {
        appsQuery = appsQuery.or(`employee_id.eq.${data.employee_id},service_id.in.(${sharedServiceIds.join(',')})`);
    } else {
        appsQuery = appsQuery.eq('employee_id', data.employee_id);
    }

    const { data: overlappingAppointments, error: conflictError } = await appsQuery;

    if (conflictError) {
        console.error('Error checking for conflicting appointments:', conflictError);
        return { error: 'Nastala chyba pri overovaní dostupnosti termínu. Prosím, skúste to znova.' };
    }

    if (overlappingAppointments && overlappingAppointments.length > 0) {
        return { error: 'Tento termín už bol bohužiaľ obsadený iným zákazníkom (alebo prístroj už bol zarezervovaný pre inú službu). Prosím, vyberte si iný termín.' };
    }

    if (await findEmployeeUnavailability(supabaseAdmin, data.employee_id, new Date(data.start_time), endObj)) {
        return { error: 'Na tento termín sa už nedá objednať. Prosím, vyberte si iný termín.' };
    }

    const { roomsAreFull, ROOM_FULL_MESSAGE } = await import('@/utils/rooms');
    const occupancy = await fetchRoomOccupancy(supabaseAdmin, data.start_time, data.end_time);
    if (roomsAreFull(occupancy, new Date(data.start_time), endObj)) {
        return { error: `${ROOM_FULL_MESSAGE} Prosím, vyberte si iný termín.` };
    }

    const { error } = await supabase
        .from('cosmetic_appointments')
        .insert({
            user_id: user.id,
            employee_id: data.employee_id,
            service_id: data.service_id,
            start_time: data.start_time,
            end_time: data.end_time,
            notes: data.notes?.slice(0, 500),
            status: 'confirmed' // Default status now confirmed
        })

    if (error) {
        console.error('Error inserting appointment:', error);
        if (error.code === '23P01') {
            return { error: 'Tento termín už bol bohužiaľ obsadený iným zákazníkom. Prosím, vyberte si iný termín.' };
        }
        return { error: 'Rezerváciu sa nepodarilo vytvoriť. Prosím, skúste to znova.' };
    }

    // Send Confirmation Email
    if (user.email && service) {
        try {
            // Use Europe/Bratislava for emails to avoid UTC shift
            const formattedDate = new Date(data.start_time).toLocaleString('sk-SK', {
                timeZone: 'Europe/Bratislava',
                day: 'numeric',
                month: 'long',
                year: 'numeric',
                hour: '2-digit',
                minute: '2-digit'
            });

            const emailSubject = `Potvrdenie rezervácie - ${service.title}`;
            const emailBody = `
                <p>Dobrý deň,</p>
                <p>Vaša rezervácia bola úspešne vytvorená.</p>
                
                <div class="highlight-box">
                    <strong>Služba:</strong> ${service.title}<br>
                    <strong>Dátum a čas:</strong> ${formattedDate}<br>
                    <strong>Trvanie:</strong> ${service.duration_minutes} min<br>
                    <strong>Cena:</strong> ${service.price} €
                </div>
                
                <p>Tešíme sa na vašu návštevu v Oasis Lounge.</p>
                <p>Ak potrebujete rezerváciu zrušiť alebo zmeniť, prosím kontaktujte nás alebo to urobte cez váš profil.</p>
            `;

            const html = getEmailTemplate(emailSubject, emailBody);

            await sendEmail({
                to: user.email,
                subject: emailSubject,
                html: html
            });
            console.log('Confirmation email sent to:', user.email);
        } catch (emailError) {
            console.error('Failed to send confirmation email:', emailError);
            // Don't fail the request if email fails, just log it
        }

        // --- NEW: Send Notification to Employee ---
        try {
            // 1. Get Employee Email
            const { data: employeeData } = await supabase
                .from('employees')
                .select('email, name')
                .eq('id', data.employee_id)
                .single();

            if (employeeData && employeeData.email) {
                const formattedDateEmp = new Date(data.start_time).toLocaleString('sk-SK', {
                    timeZone: 'Europe/Bratislava',
                    day: 'numeric',
                    month: 'long',
                    year: 'numeric',
                    hour: '2-digit',
                    minute: '2-digit'
                });

                // Get Client Name (from Profile or User Metadata)
                const { data: clientProfile } = await supabase
                    .from('profiles')
                    .select('full_name, phone, email')
                    .eq('id', user.id)
                    .single();

                const clientName = clientProfile?.full_name || user.user_metadata?.full_name || 'Klient';
                const clientPhone = clientProfile?.phone || 'N/A';
                const clientEmail = clientProfile?.email || user.email || 'N/A';

                const empSubject = `Nová rezervácia: ${service.title} - ${esc(clientName)}`;
                const empBody = `
                    <p>Ahoj ${employeeData.name},</p>
                    <p>máš novú rezerváciu na službu <strong>${service.title}</strong>.</p>
                    
                    <div style="background-color: #f9f9f9; padding: 15px; border-radius: 8px; margin: 20px 0;">
                        <p style="margin: 5px 0;"><strong>Dátum a čas:</strong> ${formattedDateEmp}</p>
                        <p style="margin: 5px 0;"><strong>Klient:</strong> ${esc(clientName)}</p>
                        <p style="margin: 5px 0;"><strong>Email:</strong> ${esc(clientEmail)}</p>
                        <p style="margin: 5px 0;"><strong>Telefón:</strong> ${esc(clientPhone)}</p>
                        ${data.notes ? `<p style="margin: 15px 0 0 0; font-style: italic;"> Poznámka: ${esc(data.notes)}</p>` : ''}
                    </div>

                    <p>Viac detailov nájdeš v <a href="${process.env.NEXT_PUBLIC_BASE_URL || 'https://profil.oasislounge.sk'}/dashboard/cosmetics/appointments">dashboarde</a>.</p>
                `;

                const empHtml = getEmailTemplate(empSubject, empBody);

                await sendEmail({
                    to: employeeData.email,
                    subject: empSubject,
                    html: empHtml
                });
                console.log('Employee notification sent to:', employeeData.email);
            }
        } catch (empError) {
            console.error('Failed to send employee notification:', empError);
        }
    }

    revalidatePath('/dashboard/cosmetics/appointments')
    revalidatePath('/dashboard')
    return { success: true }
}

export async function getEmployeeAppointments() {
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()

    if (!user) return []

    // 1. Get Employee ID for current user
    const { data: employee } = await supabase
        .from('employees')
        .select('id')
        .eq('profile_id', user.id)
        .single()

    if (!employee) return []

    // 2. Fetch appointments (paged — see fetch-all.ts)
    const { data, error } = await fetchAll((from, to) => supabase
        .from('cosmetic_appointments')
        .select(`
            *,
            cosmetic_services(title, duration_minutes, price),
            profiles(full_name, email, phone)
        `)
        .eq('employee_id', employee.id)
        .order('start_time', { ascending: true })
        .range(from, to))

    if (error) {
        console.error('Error fetching employee appointments:', error)
        return []
    }
    return data
}

export async function getAppointments(employeeId?: string) {
    const supabase = await createClient()

    const { data, error } = await fetchAll((from, to) => {
        let query = supabase
            .from('cosmetic_appointments')
            .select(`
                *,
                cosmetic_services(title, duration_minutes, price),
                employees(name, color),
                profiles(full_name, email, phone)
            `)
            .order('start_time', { ascending: true })
            .range(from, to)
        if (employeeId) query = query.eq('employee_id', employeeId)
        return query
    })

    if (error) {
        console.error('Error fetching appointments:', error)
        return []
    }
    return data
}

export async function updateAppointmentStatus(id: string, status: 'confirmed' | 'cancelled' | 'completed') {
    // Staff only. Clients cancel through cancelAppointment, which checks ownership.
    await requireEmployeeOrAdmin();
    const supabase = await createClient()

    const { error } = await supabase
        .from('cosmetic_appointments')
        .update({ status })
        .eq('id', id)

    if (error) {
        console.error('Error updating appointment status:', error)
        return { error: 'Failed to update status' }
    }

    // Send Email Notification if Cancelled
    if (status === 'cancelled') {
        try {
            // Fetch booking details including employee and client info
            const { data: booking } = await supabase
                .from('cosmetic_appointments')
                .select(`
                    *,
                    cosmetic_services(title),
                    employees(email, name),
                    profiles(full_name, email)
                `)
                .eq('id', id)
                .single();

            // Check if we have employee email
            // @ts-ignore
            const empEmail = booking?.employees?.email;
            // @ts-ignore
            const empName = booking?.employees?.name;
            // @ts-ignore
            const serviceTitle = booking?.cosmetic_services?.title;
            // @ts-ignore
            const clientName = booking?.profiles?.full_name || booking?.client_name || 'Klient';
            // @ts-ignore
            const startTimeVal = booking?.start_time;

            if (empEmail && booking) {
                const formattedDate = new Date(startTimeVal).toLocaleString('sk-SK', {
                    timeZone: 'Europe/Bratislava',
                    day: 'numeric',
                    month: 'long',
                    year: 'numeric',
                    hour: '2-digit',
                    minute: '2-digit'
                });

                const subject = `Zrušená rezervácia: ${serviceTitle} - ${esc(clientName)}`;
                const body = `
                    <p>Ahoj ${empName},</p>
                    <p>rezervácia na službu <strong>${serviceTitle}</strong> bola zrušená.</p>
                    
                    <div style="background-color: #fff0f0; padding: 15px; border-radius: 8px; margin: 20px 0; border: 1px solid #ffcccc;">
                        <p style="margin: 5px 0;"><strong>Pôvodný termín:</strong> ${formattedDate}</p>
                        <p style="margin: 5px 0;"><strong>Klient:</strong> ${esc(clientName)}</p>
                    </div>

                    <p>Aktuálny kalendár nájdeš v <a href="${process.env.NEXT_PUBLIC_BASE_URL || 'https://profil.oasislounge.sk'}/dashboard/cosmetics/appointments">dashboarde</a>.</p>
                 `;

                const html = getEmailTemplate(subject, body);

                await sendEmail({
                    to: empEmail,
                    subject: subject,
                    html: html
                });
                console.log('Cancellation notification sent to employee:', empEmail);
            }

            // The client was never told when staff cancelled — only the employee who clicked.
            // @ts-ignore
            const clientEmail = booking?.profiles?.email || booking?.client_email;
            if (clientEmail && booking) {
                const formattedDate = new Date(startTimeVal).toLocaleString('sk-SK', {
                    timeZone: 'Europe/Bratislava',
                    day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit'
                });
                const subject = `Zrušenie rezervácie - ${serviceTitle}`;
                const body = `
                    <p>Dobrý deň,</p>
                    <p>vaša rezervácia na službu <strong>${serviceTitle}</strong> dňa <strong>${formattedDate}</strong> bola zrušená.</p>
                    <p>Ak ste zrušenie nežiadali alebo si chcete vybrať nový termín, prosím kontaktujte nás, alebo si ho zarezervujte cez váš profil.</p>
                    <p>Ďakujeme za pochopenie,<br>Oasis Lounge</p>
                `;
                await sendEmail({ to: clientEmail, subject, html: getEmailTemplate(subject, body) });
                console.log('Cancellation notification sent to client:', clientEmail);
            }

        } catch (emailError) {
            console.error('Failed to send cancellation email to employee:', emailError);
        }
    }

    revalidatePath('/dashboard/cosmetics/appointments')
    revalidatePath('/dashboard')
    return { success: true }
}

export async function rescheduleAppointment(id: string, newStartTime: string, newEndTime: string) {
    const supabase = await createClient()

    // 1. Who is asking: staff may move any appointment, a client only their own.
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) return { error: 'Unauthorized' }
    const { data: callerProfile } = await supabase.from('profiles').select('role').eq('id', user.id).single();
    const isStaff = callerProfile?.role === 'admin' || callerProfile?.role === 'employee';

    // Normalize input times to real UTC instants. Callers send either a full ISO string with
    // offset ("...Z") or a naive wall-clock string ("2026-08-06T11:00:00") that means Bratislava
    // time — a naive string must NOT be left for Postgres/JS to interpret in the server timezone.
    const { getRealUtcDate } = await import('@/utils/booking-logic');
    const hasOffset = (s: string) => /(?:Z|[+-]\d{2}:?\d{2})$/.test(s);
    const startInstant = hasOffset(newStartTime) ? new Date(newStartTime) : getRealUtcDate(newStartTime);
    let endInstant = hasOffset(newEndTime) ? new Date(newEndTime) : getRealUtcDate(newEndTime);

    if (isNaN(startInstant.getTime()) || isNaN(endInstant.getTime())) {
        return { error: 'Neplatný dátum alebo čas.' };
    }

    // 2. Check for conflicting appointments on the new slot.
    // Must use the service role key — RLS hides other clients' appointments from a regular user,
    // so a conflict check with the session client would silently pass.
    const { createClient: createAdminClient } = await import('@supabase/supabase-js');
    const supabaseAdmin = createAdminClient(
        process.env.NEXT_PUBLIC_SUPABASE_URL || '',
        process.env.SUPABASE_SERVICE_ROLE_KEY || ''
    );

    const { data: currentApp } = await supabaseAdmin
        .from('cosmetic_appointments')
        .select('employee_id, service_id, user_id, status, cosmetic_services(duration_minutes)')
        .eq('id', id)
        .single();

    if (!currentApp) {
        return { error: 'Rezervácia sa nenašla.' };
    }

    if (!isStaff) {
        if (currentApp.user_id !== user.id) {
            return { error: 'Unauthorized' };
        }
        if (currentApp.status !== 'confirmed' && currentApp.status !== 'pending') {
            return { error: 'Túto rezerváciu už nie je možné presunúť.' };
        }
        // Clients get the same rules as a new booking: the deadline, and the length is the
        // service's own, never whatever the browser sent.
        const { allowed, deadlineMsg } = isBookingAllowed(startInstant);
        if (!allowed) {
            return { error: `Na tento termín sa už nedá presunúť. (Deadline: ${deadlineMsg} vopred)` };
        }
        const duration = (currentApp.cosmetic_services as any)?.duration_minutes;
        if (duration) {
            endInstant = new Date(startInstant.getTime() + duration * 60000);
        }
    }

    if (endInstant.getTime() <= startInstant.getTime()) {
        return { error: 'Koniec termínu musí byť po jeho začiatku.' };
    }

    // Same machine-sharing logic as createAppointment: services on the same machine block each other
    let sharedServiceIds: string[] = [];
    if (currentApp.service_id) {
        const { data: service } = await supabaseAdmin
            .from('cosmetic_services')
            .select('machine_id')
            .eq('id', currentApp.service_id)
            .single();

        if (service?.machine_id) {
            const { data: sharedServices } = await supabaseAdmin
                .from('cosmetic_services')
                .select('id')
                .eq('machine_id', service.machine_id);
            if (sharedServices) sharedServiceIds = sharedServices.map(s => s.id);
        }
    }

    const bufferedStartTime = new Date(startInstant.getTime() - 15 * 60000).toISOString();
    const bufferedEndTime = new Date(endInstant.getTime() + 15 * 60000).toISOString();

    let conflictQuery = supabaseAdmin
        .from('cosmetic_appointments')
        .select('id')
        .lt('start_time', bufferedEndTime)
        .gt('end_time', bufferedStartTime)
        .neq('status', 'cancelled')
        .neq('id', id);

    if (sharedServiceIds.length > 0) {
        conflictQuery = conflictQuery.or(`employee_id.eq.${currentApp.employee_id},service_id.in.(${sharedServiceIds.join(',')})`);
    } else {
        conflictQuery = conflictQuery.eq('employee_id', currentApp.employee_id);
    }

    const { data: overlappingAppointments, error: conflictError } = await conflictQuery;

    if (conflictError) {
        console.error('Error checking for conflicting appointments during reschedule:', conflictError);
        return { error: 'Nastala chyba pri overovaní dostupnosti termínu. Prosím, skúste to znova.' };
    }

    if (overlappingAppointments && overlappingAppointments.length > 0) {
        return { error: 'Tento termín už je obsadený iným zákazníkom (alebo prístroj už je zarezervovaný pre inú službu). Prosím, vyberte si iný termín.' };
    }

    if (currentApp?.employee_id) {
        const vacation = await findEmployeeUnavailability(supabaseAdmin, currentApp.employee_id, startInstant, endInstant);
        if (vacation) return { error: vacation };
    }

    const { roomsAreFull, ROOM_FULL_MESSAGE } = await import('@/utils/rooms');
    const occupancy = await fetchRoomOccupancy(supabaseAdmin, startInstant.toISOString(), endInstant.toISOString(), id);
    if (roomsAreFull(occupancy, startInstant, endInstant)) {
        return { error: `${ROOM_FULL_MESSAGE} Prosím, vyberte si iný termín.` };
    }

    // 3. Update Appointment. Ownership was verified above, so use the service role — the
    // permissive "any authenticated user may update" policy is being removed.
    // A pending appointment becomes confirmed by being moved; any other status is kept.
    const { error, data: updatedAppointment } = await supabaseAdmin
        .from('cosmetic_appointments')
        .update({
            start_time: startInstant.toISOString(),
            end_time: endInstant.toISOString(),
            status: currentApp.status === 'pending' ? 'confirmed' : currentApp.status
        })
        .eq('id', id)
        .select(`
            *,
            cosmetic_services(title, duration_minutes, price),
            profiles(email, full_name)
        `)
        .single();

    if (error) {
        console.error('Error rescheduling appointment:', error)
        if ((error as any).code === '23P01') return { error: 'Tento termín sa prekrýva s inou rezerváciou tej istej zamestnankyne. Prosím, vyberte iný termín.' }
        return { error: 'Failed to reschedule' }
    }

    // 4. Send Notification Email
    if (updatedAppointment && updatedAppointment.profiles && updatedAppointment.profiles.email) {
        try {
            const serviceTitle = updatedAppointment.cosmetic_services?.title || 'Služba';
            const formattedDate = startInstant.toLocaleString('sk-SK', {
                timeZone: 'Europe/Bratislava',
                day: 'numeric',
                month: 'long',
                year: 'numeric',
                hour: '2-digit',
                minute: '2-digit'
            });

            const emailSubject = `Zmena rezervácie - ${serviceTitle}`;
            const emailBody = `
                <p>Dobrý deň ${updatedAppointment.profiles.full_name || ''},</p>
                <p>Vaša rezervácia bola <strong>zmenená</strong>.</p>
                
                <div class="highlight-box">
                    <strong>Služba:</strong> ${serviceTitle}<br>
                    <strong>Nový termín:</strong> ${formattedDate}<br>
                    <strong>Trvanie:</strong> ${updatedAppointment.cosmetic_services?.duration_minutes} min<br>
                </div>
                
                <p>Tešíme sa na vašu návštevu v Oasis Lounge.</p>
                <p>Ak vám tento termín nevyhovuje, prosím kontaktujte nás.</p>
            `;

            const html = getEmailTemplate(emailSubject, emailBody);

            await sendEmail({
                to: updatedAppointment.profiles.email,
                subject: emailSubject,
                html: html
            });
            console.log('Reschedule email sent to:', updatedAppointment.profiles.email);
        } catch (emailError) {
            console.error('Failed to send reschedule email:', emailError);
            // Don't fail the action if email fails
        }
    }

    revalidatePath('/dashboard/cosmetics/appointments')
    revalidatePath('/dashboard')
    return { success: true }
}

export async function deleteEmployee(id: string) {
    await requireAdmin();
    const supabase = await createClient()

    // Deleting sets employee_id to NULL on her appointments: they would keep blocking a room
    // while disappearing from every staff calendar, and nobody would tell the clients.
    const { count } = await supabase
        .from('cosmetic_appointments')
        .select('id', { count: 'exact', head: true })
        .eq('employee_id', id)
        .neq('status', 'cancelled')
        .gte('start_time', new Date().toISOString())

    if ((count ?? 0) > 0) {
        return { error: `Zamestnankyňa má ešte ${count} budúcich rezervácií. Najprv ich presuňte alebo zrušte, prípadne ju iba deaktivujte.` }
    }

    const { error } = await supabase
        .from('employees')
        .delete()
        .eq('id', id)

    if (error) {
        console.error('Error deleting employee:', error)
        return { error: 'Failed to delete employee' }
    }

    revalidatePath('/dashboard/cosmetics/staff')
    return { success: true }
}

// --- Slot Calculation Logic ---

export async function getAvailableDaysInMonth(employeeId: string, serviceId: string, year: number, month: number) {
    // Must use the service role key, exactly like getAvailableSlots does. RLS only lets a
    // client see their OWN appointments (and an anonymous visitor none at all), so with the
    // session client this marked fully booked days as free.
    const { createClient: createAdminClient } = await import('@supabase/supabase-js');
    const supabase = createAdminClient(
        process.env.NEXT_PUBLIC_SUPABASE_URL || '',
        process.env.SUPABASE_SERVICE_ROLE_KEY || ''
    );

    // 1. Get Service Info
    const { data: service } = await supabase
        .from('cosmetic_services')
        .select('duration_minutes, machine_id')
        .eq('id', serviceId)
        .single();

    if (!service) return [];
    const duration = service.duration_minutes;
    const machineId = service.machine_id;

    const startDateObj = new Date(year, month - 1, 1);
    const endDateObj = new Date(year, month, 0);

    const startStr = `${year}-${String(month).padStart(2, '0')}-01`;
    const endStr = `${year}-${String(month).padStart(2, '0')}-${String(endDateObj.getDate()).padStart(2, '0')}`;

    const { data: exceptions } = await supabase
        .from('employee_availability_exceptions')
        .select('*')
        .eq('employee_id', employeeId)
        .lte('exception_date', endStr)
        .or(`end_date.gte.${startStr},exception_date.gte.${startStr}`);

    const { data: regularAvailability } = await supabase
        .from('employee_availability')
        .select('*')
        .eq('employee_id', employeeId)
        .eq('is_recurring', true)
        .eq('is_available', true);

    const searchStart = new Date(startDateObj.getTime() - 24 * 60 * 60 * 1000).toISOString();
    const searchEnd = new Date(endDateObj.getTime() + 48 * 60 * 60 * 1000).toISOString();

    let sharedServiceIds: string[] = [];
    if (machineId) {
        const { data: sharedServices } = await supabase
            .from('cosmetic_services')
            .select('id')
            .eq('machine_id', machineId);
        if (sharedServices) sharedServiceIds = sharedServices.map(s => s.id);
    }

    const { data: allAppointments } = await supabase
        .from('cosmetic_appointments')
        .select('start_time, end_time, employee_id, service_id')
        .gte('start_time', searchStart)
        .lte('start_time', searchEnd)
        .filter('status', 'neq', 'cancelled');

    const appointments = (allAppointments || []).filter(a =>
        a.employee_id === employeeId || sharedServiceIds.includes(a.service_id)
    );

    const { getRealUtcDate } = await import('@/utils/booking-logic');
    const { roomsAreFull } = await import('@/utils/rooms');

    const daysInMonth = endDateObj.getDate();
    const availableDates: string[] = [];
    const nowLocal = new Date();

    for (let day = 1; day <= daysInMonth; day++) {
        const dateStr = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;

        const currentDateObj = new Date(year, month - 1, day);
        if (currentDateObj < new Date(nowLocal.getFullYear(), nowLocal.getMonth(), nowLocal.getDate())) {
            continue;
        }

        const activeSlots = [];
        const dayExceptions = exceptions?.filter(e => {
            if (e.end_date) {
                return dateStr >= e.exception_date && dateStr <= e.end_date;
            }
            return e.exception_date === dateStr;
        }) || [];

        const availableExceptions = dayExceptions.filter(e => e.is_available);
        const unavailableExceptions = dayExceptions.filter(e => !e.is_available);

        if (unavailableExceptions.some(e => !e.start_time || !e.end_time)) {
            continue; // Full day off
        }

        if (availableExceptions.length > 0) {
            activeSlots.push(...availableExceptions.map(e => ({ start_time: e.start_time, end_time: e.end_time })));
        } else {
            const dayOfWeek = currentDateObj.getDay();
            const regularSlots = regularAvailability?.filter(r => r.day_of_week === dayOfWeek) || [];
            if (regularSlots.length > 0) {
                activeSlots.push(...regularSlots.map(s => ({ start_time: s.start_time, end_time: s.end_time })));
            }
        }

        if (activeSlots.length === 0) continue;

        let hasAvailableSlot = false;

        for (const range of activeSlots) {
            if (!range.start_time || !range.end_time || hasAvailableSlot) break;

            const [startH, startM] = range.start_time.split(':').map(Number);
            const [endH, endM] = range.end_time.split(':').map(Number);

            let currentMinutes = startH * 60 + startM;
            const endMinutes = endH * 60 + endM;

            while (currentMinutes + duration <= endMinutes) {
                const hStr = Math.floor(currentMinutes / 60).toString().padStart(2, '0');
                const mStr = (currentMinutes % 60).toString().padStart(2, '0');
                const slotLocalTimeStr = `${hStr}:${mStr}`;

                const slotStartUTC = getRealUtcDate(`${dateStr}T${slotLocalTimeStr}:00`);
                const slotEndUTC = new Date(slotStartUTC.getTime() + duration * 60000);

                const slotStartBuffered = new Date(slotStartUTC.getTime() - 15 * 60000);
                const slotEndBuffered = new Date(slotEndUTC.getTime() + 15 * 60000);

                const isCollision = appointments?.some(app => {
                    const appStart = new Date(app.start_time);
                    const appEnd = new Date(app.end_time);
                    return (slotStartBuffered < appEnd && slotEndBuffered > appStart);
                });

                const isExceptionCollision = unavailableExceptions.some(exc => {
                    if (!exc.start_time || !exc.end_time) return false;
                    const [excStartH, excStartM] = exc.start_time.split(':').map(Number);
                    const [excEndH, excEndM] = exc.end_time.split(':').map(Number);
                    const excStartMins = excStartH * 60 + excStartM;
                    const excEndMins = excEndH * 60 + excEndM;
                    return (currentMinutes < excEndMins && (currentMinutes + duration) > excStartMins);
                });

                const isRoomCollision = roomsAreFull(allAppointments, slotStartUTC, slotEndUTC);

                if (!isCollision && !isExceptionCollision && !isRoomCollision) {
                    const { allowed } = isBookingAllowed(slotStartUTC);
                    if (allowed) {
                        hasAvailableSlot = true;
                        break;
                    }
                }
                currentMinutes += 10;
            }
        }

        if (hasAvailableSlot) {
            availableDates.push(dateStr);
        }
    }

    return availableDates;
}

export async function getAvailableDaysInMonthAnyEmployee(employeeId: string, serviceId: string, year: number, month: number) {
    const { createClient: createAdminClient } = await import('@supabase/supabase-js');
    const supabase = createAdminClient(
        process.env.NEXT_PUBLIC_SUPABASE_URL || '',
        process.env.SUPABASE_SERVICE_ROLE_KEY || ''
    );

    // Get all active employees for this service
    const { data: employeeIds } = await supabase
        .from('employee_services')
        .select('employee_id, employees!inner(is_active)')
        .eq('service_id', serviceId)
        .eq('employees.is_active', true);

    if (!employeeIds || employeeIds.length === 0) return [];

    const allPromises = employeeIds.map(emp => getAvailableDaysInMonth(emp.employee_id, serviceId, year, month));
    const results = await Promise.all(allPromises);

    const uniqueDates = new Set<string>();
    results.forEach(dates => dates.forEach(d => uniqueDates.add(d)));

    return Array.from(uniqueDates).sort();
}

export async function getAvailableSlots(employeeId: string, serviceId: string, date: string) {
    noStore(); // ENSURE LIVE DATA IS ALWAYS FETCHED, BYPASS NEXT.JS CACHE
    // date format: 'YYYY-MM-DD'

    // We MUST use the service role key to bypass RLS, because unauthenticated users
    // who are booking an appointment don't have a session, and thus can't read appointments to check for overlaps
    const { createClient } = await import('@supabase/supabase-js');
    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || '';
    const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
    const supabaseAdmin = createClient(supabaseUrl, supabaseKey);

    // 1. Get Service Info
    const { data: service } = await supabaseAdmin
        .from('cosmetic_services')
        .select('duration_minutes, machine_id')
        .eq('id', serviceId)
        .single()

    if (!service) return []
    const duration = service.duration_minutes
    const machineId = service.machine_id

    // 2. Get Employee Availability
    // First check for specific date exceptions (fetch ALL for the date)
    const { data: exceptions } = await supabaseAdmin
        .from('employee_availability_exceptions')
        .select('*')
        .eq('employee_id', employeeId)
        .lte('exception_date', date)
        .or(`end_date.gte.${date},exception_date.gte.${date}`);

    const dayExceptions = exceptions?.filter(e => {
        if (e.end_date) {
            return date >= e.exception_date && date <= e.end_date;
        }
        return e.exception_date === date;
    }) || [];

    const availableExceptions = dayExceptions.filter(e => e.is_available);
    const unavailableExceptions = dayExceptions.filter(e => !e.is_available);

    if (unavailableExceptions.some(e => !e.start_time || !e.end_time)) {
        return [];
    }

    const activeSlots = [];

    if (availableExceptions.length > 0) {
        activeSlots.push(...availableExceptions.map(e => ({
            start_time: e.start_time,
            end_time: e.end_time
        })));
    } else {
        // Fallback to weekly recurring
        const dayOfWeek = new Date(date).getDay();
        const { data: regularSlots } = await supabaseAdmin
            .from('employee_availability')
            .select('*')
            .eq('employee_id', employeeId)
            .eq('is_recurring', true)
            .eq('day_of_week', dayOfWeek)
            .eq('is_available', true);

        if (regularSlots && regularSlots.length > 0) {
            activeSlots.push(...regularSlots.map(s => ({
                start_time: s.start_time,
                end_time: s.end_time
            })));
        }
    }

    if (activeSlots.length === 0) {
        return [];
    }

    // 3. Get Existing Appointments
    // Wide bounds to catch appointments shifted to previous/next days due to UTC offsets
    const searchStart = new Date(new Date(date).getTime() - 24 * 60 * 60 * 1000).toISOString();
    const searchEnd = new Date(new Date(date).getTime() + 48 * 60 * 60 * 1000).toISOString();

    let sharedServiceIds: string[] = [];
    if (machineId) {
        const { data: sharedServices } = await supabaseAdmin
            .from('cosmetic_services')
            .select('id')
            .eq('machine_id', machineId);
        if (sharedServices) sharedServiceIds = sharedServices.map(s => s.id);
    }

    // Every appointment of the day is needed: the employee's own and the device's for the
    // usual collision check, and all of them together for the two-room limit.
    const { data: allAppointments } = await supabaseAdmin
        .from('cosmetic_appointments')
        .select('start_time, end_time, employee_id, service_id')
        .gte('start_time', searchStart)
        .lte('start_time', searchEnd)
        .filter('status', 'neq', 'cancelled');

    const appointments = (allAppointments || []).filter(a =>
        a.employee_id === employeeId || sharedServiceIds.includes(a.service_id)
    );

    // 4. Generate Slots from ALL active ranges
    const slots: string[] = []

    const { getRealUtcDate, isBookingLocked } = await import('@/utils/booking-logic');
    const { roomsAreFull } = await import('@/utils/rooms');

    for (const range of activeSlots) {
        if (!range.start_time || !range.end_time) continue;

        const [startH, startM] = range.start_time.split(':').map(Number);
        const [endH, endM] = range.end_time.split(':').map(Number);

        let currentMinutes = startH * 60 + startM;
        const endMinutes = endH * 60 + endM;

        while (currentMinutes + duration <= endMinutes) {
            const hStr = Math.floor(currentMinutes / 60).toString().padStart(2, '0');
            const mStr = (currentMinutes % 60).toString().padStart(2, '0');
            const slotLocalTimeStr = `${hStr}:${mStr}`;

            // We MUST evaluate the local time strictly converted to UTC using the exact same logic as BookingWizard
            // to ensure accurate collisions against the UTC times in the database.
            // When user clicks 11:00, they mean 10:00 UTC (in winter).
            const slotStartUTC = getRealUtcDate(`${date}T${slotLocalTimeStr}:00`);
            const slotEndUTC = new Date(slotStartUTC.getTime() + duration * 60000);

            const slotStartBuffered = new Date(slotStartUTC.getTime() - 15 * 60000);
            const slotEndBuffered = new Date(slotEndUTC.getTime() + 15 * 60000);

            // Check collision with genuine DB UTC appointments
            const isCollision = appointments?.some(app => {
                const appStart = new Date(app.start_time);
                const appEnd = new Date(app.end_time);

                return (slotStartBuffered < appEnd && slotEndBuffered > appStart)
            })

            const isExceptionCollision = unavailableExceptions.some(exc => {
                if (!exc.start_time || !exc.end_time) return false;
                const [excStartH, excStartM] = exc.start_time.split(':').map(Number);
                const [excEndH, excEndM] = exc.end_time.split(':').map(Number);
                const excStartMins = excStartH * 60 + excStartM;
                const excEndMins = excEndH * 60 + excEndM;
                return (currentMinutes < excEndMins && (currentMinutes + duration) > excStartMins);
            });

            const isRoomCollision = roomsAreFull(allAppointments, slotStartUTC, slotEndUTC);

            if (!isCollision && !isExceptionCollision && !isRoomCollision) {
                // Check Deadline using real UTC date
                const { isLocked } = isBookingLocked(slotStartUTC);

                if (!isLocked) {
                    if (!slots.includes(slotLocalTimeStr)) {
                        slots.push(slotLocalTimeStr)
                    }
                }
            }

            // Increment by 10 min intervals
            currentMinutes += 10;
        }
    }

    return slots.sort() // Sort slots chronologically
}

export async function getAvailableSlotsAnyEmployee(employeeId: string, serviceId: string, date: string) {
    noStore();
    const { createClient } = await import('@supabase/supabase-js');
    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || '';
    const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
    const supabaseAdmin = createClient(supabaseUrl, supabaseKey);

    // 1. Get all active employees who can perform this service
    const { data: employees } = await supabaseAdmin
        .from('employee_services')
        .select('employee_id, employees!inner(is_active)')
        .eq('service_id', serviceId)
        .eq('employees.is_active', true);

    if (!employees || employees.length === 0) return [];

    // 2. Fetch slots for each employee
    const allSlotsPromises = employees.map(emp => getAvailableSlots(emp.employee_id, serviceId, date));
    const allSlotsArrays = await Promise.all(allSlotsPromises);

    // 3. Merge and deduplicate slots
    const mergedSlots = new Set<string>();
    allSlotsArrays.forEach(slots => {
        slots.forEach(slot => mergedSlots.add(slot));
    });

    return Array.from(mergedSlots).sort();
}

export async function promoteToEmployee(userId: string, name: string, email: string) {
    await requireAdmin();
    const supabase = await createClient();

    // 1. Check if employee record already exists
    const { data: existing } = await supabase
        .from('employees')
        .select('id')
        .or(`email.eq.${email},profile_id.eq.${userId}`)
        .maybeSingle();

    if (existing) {
        // Employee record exists, ensure it's linked
        await supabase.from('employees').update({ profile_id: userId, email }).eq('id', existing.id);
    } else {
        // Create new employee record
        const { error: createError } = await supabase.from('employees').insert({
            name: name || 'Employee',
            email: email,
            role_type: 'employee', // If such specific column exists, otherwise just default
            is_active: true,
            profile_id: userId
        });
        if (createError) {
            console.error('Error creating linked employee:', createError);
            return { error: 'Failed to create employee record' };
        }
    }

    // 2. Update Profile Role
    const { error: roleError } = await supabase
        .from('profiles')
        .update({ role: 'employee' })
        .eq('id', userId);

    if (roleError) {
        console.error('Error updating profile role:', roleError);
        return { error: 'Failed to update user role' };
    }

    revalidatePath(`/admin/users/${userId}`);
    revalidatePath('/dashboard/cosmetics/staff');
    return { success: true };
}

export async function getUserAppointments() {
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()

    if (!user) return []

    const { data, error } = await supabase
        .from('cosmetic_appointments')
        .select(`
            *,
            cosmetic_services(title, duration_minutes, price),
            employees(name, color)
        `)
        .eq('user_id', user.id)
        .gte('start_time', new Date().toISOString())
        .order('start_time', { ascending: true })

    if (error) {
        console.error('Error fetching user appointments:', error)
        return []
    }
    return data
}

export async function cancelAppointment(id: string) {
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()

    if (!user) return { error: 'Unauthorized' }

    // 1. Check Permissions
    const { data: profile } = await supabase.from('profiles').select('role').eq('id', user.id).single();
    const isStaff = profile?.role === 'employee' || profile?.role === 'admin';

    // 2. Fetch details for email BEFORE cancelling (to get service name etc)
    let query = supabase
        .from('cosmetic_appointments')
        .select(`
            *,
            cosmetic_services(title),
            employees(email, name),
            profiles(full_name)
        `)
        .eq('id', id);

    if (!isStaff) {
        query = query.eq('user_id', user.id);
    }

    const { data: appointment } = await query.single();

    if (!appointment) {
        return { error: 'Rezervácia sa nenašla alebo nemáte oprávnenie.' };
    }

    // 3. Cancellation
    let updateQuery = supabase
        .from('cosmetic_appointments')
        .update({ status: 'cancelled' })
        .eq('id', id);

    if (!isStaff) {
        updateQuery = updateQuery.eq('user_id', user.id);
    }

    const { error } = await updateQuery;

    if (error) {
        console.error('Error cancelling appointment:', error)
        return { error: 'Failed to cancel appointment' }
    }

    // 3. Send Cancellation Email
    if (appointment && appointment.cosmetic_services) {
        try {
            const formattedDate = new Date(appointment.start_time).toLocaleString('sk-SK', {
                timeZone: 'Europe/Bratislava',
                day: 'numeric',
                month: 'long',
                year: 'numeric',
                hour: '2-digit',
                minute: '2-digit'
            });
            const serviceName = appointment.cosmetic_services.title;

            const emailSubject = `Zrušenie rezervácie - ${serviceName}`;
            const emailBody = `
                <p>Dobrý deň,</p>
                <p>Vaša rezervácia na službu <strong>${serviceName}</strong> (termín: ${formattedDate}) bola úspešne zrušená.</p>
                <p>Dúfame, že si čoskoro nájdete iný termín.</p>
                
                <div style="text-align: center; margin-top: 20px;">
                     <a href="${process.env.NEXT_PUBLIC_BASE_URL || 'https://profil.oasislounge.sk'}/dashboard/cosmetics" class="button">Nová rezervácia</a>
                </div>
            `;

            const html = getEmailTemplate(emailSubject, emailBody);

            await sendEmail({
                to: user.email || '',
                subject: emailSubject,
                html: html
            });
        } catch (mailError) {
            console.error('Failed to send cancellation email:', mailError);
        }
    }

    // 4. Send Cancellation Email to Employee
    // @ts-ignore
    const empEmail = appointment?.employees?.email;
    if (appointment && empEmail) {
        try {
            // @ts-ignore
            const empName = appointment.employees?.name || 'Kolega';
            // @ts-ignore
            const serviceName = appointment.cosmetic_services?.title || 'Služba';
            // @ts-ignore
            const clientName = appointment.profiles?.full_name || 'Klient';
            const formattedDate = new Date(appointment.start_time).toLocaleString('sk-SK', {
                timeZone: 'Europe/Bratislava',
                day: 'numeric',
                month: 'long',
                year: 'numeric',
                hour: '2-digit',
                minute: '2-digit'
            });

            const subject = `Zrušená rezervácia: ${serviceName} - ${esc(clientName)}`;
            const body = `
                <p>Ahoj ${empName},</p>
                <p>klient zrušil rezerváciu na službu <strong>${serviceName}</strong>.</p>
                
                <div style="background-color: #fff0f0; padding: 15px; border-radius: 8px; margin: 20px 0; border: 1px solid #ffcccc;">
                     <p style="margin: 5px 0;"><strong>Pôvodný termín:</strong> ${formattedDate}</p>
                     <p style="margin: 5px 0;"><strong>Klient:</strong> ${esc(clientName)}</p>
                </div>

                <p>Aktuálny kalendár nájdeš v <a href="${process.env.NEXT_PUBLIC_BASE_URL || 'https://profil.oasislounge.sk'}/dashboard/cosmetics/appointments">dashboarde</a>.</p>
            `;

            const html = getEmailTemplate(subject, body);

            await sendEmail({
                to: empEmail,
                subject: subject,
                html: html
            });
            console.log('Cancellation notification sent to employee:', empEmail);

        } catch (empError) {
            console.error('Failed to send employee cancellation email:', empError);
        }
    }

    revalidatePath('/dashboard/cosmetics/appointments')
    revalidatePath('/dashboard')
    return { success: true }
}



// --- Manual Reservations (Employee/Admin) ---

export async function createManualReservation(prevState: any, formData: FormData) {
    await requireEmployeeOrAdmin();
    const supabase = await createClient();

    const serviceId = formData.get('serviceId') as string;
    const employeeId = formData.get('employeeId') as string;
    const date = formData.get('date') as string;
    const time = formData.get('time') as string; // HH:mm
    const notes = formData.get('notes') as string;

    // Guest info
    const clientName = formData.get('clientName') as string;
    const clientEmail = formData.get('clientEmail') as string;
    const clientPhone = formData.get('clientPhone') as string;

    if (!serviceId || !employeeId || !date || !time) {
        return { error: 'Chýbajú povinné údaje (služba, zamestnanec, dátum, čas).' };
    }
    // A reservation without a name shows up everywhere as an unknown client.
    if (!clientName || !clientName.trim()) {
        return { error: 'Zadajte meno klienta.' };
    }

    // Construct timestamps
    const { getRealUtcDate } = await import('@/utils/booking-logic');
    const startDateTime = getRealUtcDate(`${date}T${time}:00`);

    // Get duration to calculate end time
    const { data: service } = await supabase.from('cosmetic_services').select('duration_minutes, title').eq('id', serviceId).single();
    if (!service) return { error: 'Služba sa nenašla.' };

    const endDateTime = new Date(startDateTime.getTime() + service.duration_minutes * 60000);
    // Determine the local end time string for logic boundaries Check exceptions
    const endTime = endDateTime.toLocaleTimeString('sk-SK', { timeZone: 'Europe/Bratislava', hour: '2-digit', minute: '2-digit' });

    // --- Availability Check ---

    // Staff may book outside the regular weekly schedule, but never into a day off /
    // vacation — the client asked for that to be a hard rule.
    const vacation = await findEmployeeUnavailability(supabase, employeeId, startDateTime, endDateTime);
    if (vacation) {
        return { error: vacation };
    }

    // 3. Check Conflicts with existing appointments
    const { count: conflictCount } = await checkConflictingAppointments(employeeId, date, time, endTime);
    if (conflictCount > 0) {
        return { error: 'V tomto čase už existuje iná rezervácia.' };
    }
    if (await hasEmployeeOrDeviceConflict(supabase, employeeId, serviceId, startDateTime.toISOString(), endDateTime.toISOString())) {
        return { error: 'Prístroj pre túto službu je v tomto čase obsadený inou rezerváciou.' };
    }

    // Two-room limit is only a warning for staff — they may knowingly override it.
    if (formData.get('ignoreRoomWarning') !== '1') {
        const { roomsAreFull, ROOM_FULL_MESSAGE } = await import('@/utils/rooms');
        const occupancy = await fetchRoomOccupancy(supabase, startDateTime.toISOString(), endDateTime.toISOString());
        if (roomsAreFull(occupancy, startDateTime, endDateTime)) {
            return { roomWarning: ROOM_FULL_MESSAGE };
        }
    }

    // Check if user exists with this email to link them?
    // Optional feature: strict linking or loose linking.
    let userId = null;
    if (clientEmail) {
        const { data: existingUser } = await supabase.from('profiles').select('id').ilike('email', clientEmail.trim()).limit(1).maybeSingle();
        if (existingUser) {
            userId = existingUser.id;
        }
    }

    const { error } = await supabase
        .from('cosmetic_appointments')
        .insert({
            service_id: serviceId,
            employee_id: employeeId,
            start_time: startDateTime.toISOString(),
            end_time: endDateTime.toISOString(),
            user_id: userId, // Link if found, else NULL
            client_name: clientName,
            client_email: clientEmail,
            client_phone: clientPhone,
            notes: notes?.slice(0, 500),
            status: 'confirmed', // Manual reservations are usually confirmed immediately
            created_at: new Date().toISOString()
        });

    if (error) {
        console.error('Error creating manual reservation:', error);
        if (error.code === '23P01') return { error: 'Tento termín sa prekrýva s inou rezerváciou tej istej zamestnankyne. Prosím, vyberte iný termín.' };
        return { error: 'Chyba pri vytváraní rezervácie: ' + error.message };
    }

    // --- Send Email to Employee ---
    try {
        const { data: employeeData } = await supabase
            .from('employees')
            .select('email, name')
            .eq('id', employeeId)
            .single();

        if (employeeData && employeeData.email) {
            const formattedDateEmp = new Date(startDateTime).toLocaleString('sk-SK', {
                timeZone: 'Europe/Bratislava',
                day: 'numeric',
                month: 'long',
                year: 'numeric',
                hour: '2-digit',
                minute: '2-digit'
            });

            // Use provided client info
            const cName = clientName || 'Klient';
            const cPhone = clientPhone || 'N/A';
            const cEmail = clientEmail || 'N/A';

            const empSubject = `Nová rezervácia (Manuálna): ${service.title || 'Služba'} - ${cName}`;
            const empBody = `
                <p>Ahoj ${employeeData.name},</p>
                <p>bola vytvorená nová (manuálna) rezervácia na službu <strong>${service.title || 'Služba'}</strong>.</p>
                
                <div style="background-color: #f9f9f9; padding: 15px; border-radius: 8px; margin: 20px 0;">
                    <p style="margin: 5px 0;"><strong>Dátum a čas:</strong> ${formattedDateEmp}</p>
                    <p style="margin: 5px 0;"><strong>Klient:</strong> ${cName}</p>
                    <p style="margin: 5px 0;"><strong>Email:</strong> ${cEmail}</p>
                    <p style="margin: 5px 0;"><strong>Telefón:</strong> ${cPhone}</p>
                    ${notes ? `<p style="margin: 15px 0 0 0; font-style: italic;"> Poznámka: ${esc(notes)}</p>` : ''}
                </div>

                <p>Viac detailov nájdeš v <a href="${process.env.NEXT_PUBLIC_BASE_URL || 'https://profil.oasislounge.sk'}/dashboard/cosmetics/appointments">dashboarde</a>.</p>
            `;

            const empHtml = getEmailTemplate(empSubject, empBody);

            await sendEmail({
                to: employeeData.email,
                subject: empSubject,
                html: empHtml
            });
            console.log('Employee notification sent to:', employeeData.email);
        }
    } catch (empError) {
        console.error('Failed to send employee notification (manual):', empError);
    }

    revalidatePath('/dashboard/cosmetics/appointments');
    revalidatePath('/dashboard');
    return { success: true, message: 'Rezervácia bola úspešne vytvorená.' };
}

// --- Admin Reservations ---

export async function getAdminCosmeticAppointments() {
    await requireAdmin();
    const supabase = await createClient();

    const { data, error } = await supabase
        .from('cosmetic_appointments')
        .select(`
            *,
            cosmetic_services(title, duration_minutes, price),
            employees(name, color),
            profiles(full_name, email, phone)
        `)
        .order('start_time', { ascending: false });

    if (error) {
        console.error('Error fetching admin cosmetic appointments:', error);
        return [];
    }

    return data;
}

export async function createAdminCosmeticAppointment(data: {
    employee_id: string;
    service_id: string;
    start_time: string;
    end_time: string;
    notes?: string;
    client_name?: string;
    client_email?: string;
    client_phone?: string;
    user_id?: string;
    ignoreRoomWarning?: boolean;
}) {
    await requireAdmin();
    const supabase = await createClient();

    if (!data.client_name || !data.client_name.trim()) {
        return { error: 'Zadajte meno klienta.' };
    }

    if (new Date(data.end_time).getTime() <= new Date(data.start_time).getTime()) {
        return { error: 'Koniec termínu musí byť po jeho začiatku.' };
    }

    if (await hasEmployeeOrDeviceConflict(supabase, data.employee_id, data.service_id, data.start_time, data.end_time)) {
        return { error: 'Tento termín koliduje s inou rezerváciou (zamestnankyňa alebo prístroj, vrátane 15-min medzery).' };
    }

    const vacation = await findEmployeeUnavailability(
        supabase, data.employee_id, new Date(data.start_time), new Date(data.end_time)
    );
    if (vacation) {
        return { error: vacation };
    }

    if (!data.ignoreRoomWarning) {
        const { roomsAreFull, ROOM_FULL_MESSAGE } = await import('@/utils/rooms');
        const occupancy = await fetchRoomOccupancy(supabase, data.start_time, data.end_time);
        if (roomsAreFull(occupancy, new Date(data.start_time), new Date(data.end_time))) {
            return { roomWarning: ROOM_FULL_MESSAGE };
        }
    }

    const { error } = await supabase
        .from('cosmetic_appointments')
        .insert({
            employee_id: data.employee_id,
            service_id: data.service_id,
            start_time: data.start_time,
            end_time: data.end_time,
            notes: data.notes?.slice(0, 500),
            status: 'confirmed',
            user_id: data.user_id || null,
            client_name: data.client_name || null,
            client_email: data.client_email || null,
            client_phone: data.client_phone || null
        });

    if (error) {
        console.error('Error creating admin appointment:', error);
        if (error.code === '23P01') return { error: 'Tento termín sa prekrýva s inou rezerváciou tej istej zamestnankyne. Prosím, vyberte iný termín.' };
        return { error: 'Nepodarilo sa vytvoriť rezerváciu.' };
    }

    // --- Send Email to Employee ---
    try {
        const { data: service } = await supabase.from('cosmetic_services').select('title').eq('id', data.service_id).single();

        const { data: employeeData } = await supabase
            .from('employees')
            .select('email, name')
            .eq('id', data.employee_id)
            .single();

        if (employeeData && employeeData.email) {
            const formattedDateEmp = new Date(data.start_time).toLocaleString('sk-SK', {
                timeZone: 'Europe/Bratislava',
                day: 'numeric',
                month: 'long',
                year: 'numeric',
                hour: '2-digit',
                minute: '2-digit'
            });

            // Use provided client info
            const cName = data.client_name || 'Klient';
            const cPhone = data.client_phone || 'N/A';
            const cEmail = data.client_email || 'N/A';

            const empSubject = `Nová rezervácia (Admin): ${service?.title || 'Služba'} - ${cName}`;
            const empBody = `
                <p>Ahoj ${employeeData.name},</p>
                <p>admin ti pridelil novú rezerváciu na službu <strong>${service?.title || 'Služba'}</strong>.</p>
                
                <div style="background-color: #f9f9f9; padding: 15px; border-radius: 8px; margin: 20px 0;">
                    <p style="margin: 5px 0;"><strong>Dátum a čas:</strong> ${formattedDateEmp}</p>
                    <p style="margin: 5px 0;"><strong>Klient:</strong> ${cName}</p>
                    <p style="margin: 5px 0;"><strong>Email:</strong> ${cEmail}</p>
                    <p style="margin: 5px 0;"><strong>Telefón:</strong> ${cPhone}</p>
                    ${data.notes ? `<p style="margin: 15px 0 0 0; font-style: italic;"> Poznámka: ${esc(data.notes)}</p>` : ''}
                </div>

                <p>Viac detailov nájdeš v <a href="${process.env.NEXT_PUBLIC_BASE_URL || 'https://profil.oasislounge.sk'}/dashboard/cosmetics/appointments">dashboarde</a>.</p>
            `;

            const empHtml = getEmailTemplate(empSubject, empBody);

            await sendEmail({
                to: employeeData.email,
                subject: empSubject,
                html: empHtml
            });
            console.log('Employee notification sent to:', employeeData.email);
        }
    } catch (empError) {
        console.error('Failed to send employee notification (admin):', empError);
    }

    revalidatePath('/admin/cosmetics/reservations');
    revalidatePath('/dashboard/cosmetics/appointments');
    return { success: true };
}

export async function updateAdminCosmeticAppointment(id: string, data: {
    start_time: string;
    end_time: string;
    employee_id: string;
    service_id: string;
    notes?: string;
    client_name?: string;
    client_email?: string;
    client_phone?: string;
    ignoreRoomWarning?: boolean;
}) {
    await requireAdmin();
    const supabase = await createClient();

    if (!data.client_name || !data.client_name.trim()) {
        return { error: 'Zadajte meno klienta.' };
    }

    if (new Date(data.end_time).getTime() <= new Date(data.start_time).getTime()) {
        return { error: 'Koniec termínu musí byť po jeho začiatku.' };
    }

    if (await hasEmployeeOrDeviceConflict(supabase, data.employee_id, data.service_id, data.start_time, data.end_time, id)) {
        return { error: 'Tento termín koliduje s inou rezerváciou (zamestnankyňa alebo prístroj, vrátane 15-min medzery).' };
    }

    // Only when the time or the employee changes — editing a note on an appointment that
    // already sits in a vacation (booked before this rule existed) must still work.
    const { data: before } = await supabase
        .from('cosmetic_appointments')
        .select('start_time, end_time, employee_id')
        .eq('id', id)
        .single();
    const moved = !before
        || before.employee_id !== data.employee_id
        || new Date(before.start_time).getTime() !== new Date(data.start_time).getTime()
        || new Date(before.end_time).getTime() !== new Date(data.end_time).getTime();
    if (moved) {
        const vacation = await findEmployeeUnavailability(
            supabase, data.employee_id, new Date(data.start_time), new Date(data.end_time)
        );
        if (vacation) {
            return { error: vacation };
        }
    }

    if (!data.ignoreRoomWarning) {
        const { roomsAreFull, ROOM_FULL_MESSAGE } = await import('@/utils/rooms');
        const occupancy = await fetchRoomOccupancy(supabase, data.start_time, data.end_time, id);
        if (roomsAreFull(occupancy, new Date(data.start_time), new Date(data.end_time))) {
            return { roomWarning: ROOM_FULL_MESSAGE };
        }
    }

    const { error } = await supabase
        .from('cosmetic_appointments')
        .update({
            start_time: data.start_time,
            end_time: data.end_time,
            employee_id: data.employee_id,
            service_id: data.service_id,
            notes: data.notes?.slice(0, 500),
            client_name: data.client_name || null,
            client_email: data.client_email || null,
            client_phone: data.client_phone || null
        })
        .eq('id', id);

    if (error) {
        console.error('Error updating admin appointment:', error);
        if (error.code === '23P01') return { error: 'Tento termín sa prekrýva s inou rezerváciou tej istej zamestnankyne. Prosím, vyberte iný termín.' };
        return { error: 'Nepodarilo sa upraviť rezerváciu.' };
    }

    revalidatePath('/admin/cosmetics/reservations');
    revalidatePath('/dashboard/cosmetics/appointments');
    return { success: true };
}

export async function deleteAdminCosmeticAppointment(id: string) {
    await requireAdmin();
    const supabase = await createClient();

    const { error } = await supabase
        .from('cosmetic_appointments')
        .delete()
        .eq('id', id);

    if (error) {
        console.error('Error deleting admin appointment:', error);
        return { error: 'Nepodarilo sa zmazať rezerváciu.' };
    }

    revalidatePath('/admin/cosmetics/reservations');
    revalidatePath('/dashboard/cosmetics/appointments');
    return { success: true };
}

export async function rescheduleCosmeticAppointment(id: string, data: { start_time: string; end_time: string; employee_id: string }) {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();

    if (!user) return { error: 'Unauthorized' };

    // 1. Check Permissions and fetch existing appointment
    const { data: profile } = await supabase.from('profiles').select('role').eq('id', user.id).single();
    const isStaff = profile?.role === 'employee' || profile?.role === 'admin';

    let query = supabase
        .from('cosmetic_appointments')
        .select(`*, cosmetic_services(title), employees(email, name), profiles(full_name)`)
        .eq('id', id);

    if (!isStaff) {
        query = query.eq('user_id', user.id);
    }

    const { data: existingApp } = await query.single();

    if (!existingApp) {
        return { error: 'Rezervácia sa nenašla alebo nemáte oprávnenie na jej úpravu.' };
    }

    // 2. Check for overlapping appointments
    const { data: overlappingAppointments, error: conflictError } = await supabase
        .from('cosmetic_appointments')
        .select('id')
        .eq('employee_id', data.employee_id)
        .lt('start_time', data.end_time)
        .gt('end_time', data.start_time)
        .neq('status', 'cancelled')
        .neq('id', id);

    if (conflictError) {
        return { error: 'Nastala chyba pri overovaní dostupnosti termínu.' };
    }

    if (overlappingAppointments && overlappingAppointments.length > 0) {
        return { error: 'Vybraný termín už je obsadený iným zákazníkom.' };
    }

    // 3. Update the appointment
    const { error: updateError } = await supabase
        .from('cosmetic_appointments')
        .update({
            start_time: data.start_time,
            end_time: data.end_time,
            employee_id: data.employee_id,
        })
        .eq('id', id);

    if (updateError) {
        return { error: 'Nepodarilo sa presunúť rezerváciu.' };
    }

    // 4. Send emails
    try {
        const formattedOldDate = new Date(existingApp.start_time).toLocaleString('sk-SK', { timeZone: 'Europe/Bratislava', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' });
        const formattedNewDate = new Date(data.start_time).toLocaleString('sk-SK', { timeZone: 'Europe/Bratislava', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' });
        // @ts-ignore
        const serviceName = existingApp.cosmetic_services?.title || 'Služba';

        // Client Email
        if (user.email) {
            const clientSubject = `Zmena termínu - ${serviceName}`;
            const clientBody = `
                <p>Dobrý deň,</p>
                <p>Vaša rezervácia na službu <strong>${serviceName}</strong> bola úspešne presunutá.</p>
                <div style="background-color: #f9f9f9; padding: 15px; border-radius: 8px; margin: 20px 0;">
                     <p style="margin: 5px 0;"><del>Pôvodný termín: ${formattedOldDate}</del></p>
                     <p style="margin: 5px 0;"><strong>Nový termín: ${formattedNewDate}</strong></p>
                </div>
            `;
            await sendEmail({ to: user.email, subject: clientSubject, html: getEmailTemplate(clientSubject, clientBody) });
        }

        // Employee Email
        // @ts-ignore
        const oldEmpEmail = existingApp.employees?.email;
        if (oldEmpEmail) {
            const empSubject = `Zmena termínu: ${serviceName}`;
            // @ts-ignore
            const clientName = existingApp.profiles?.full_name || existingApp.client_name || 'Klient';
            const empBody = `
                <p>Ahoj,</p>
                <p>klient presunul rezerváciu na službu <strong>${serviceName}</strong>.</p>
                <div style="background-color: #f0f8ff; padding: 15px; border-radius: 8px; margin: 20px 0;">
                     <p style="margin: 5px 0;"><del>Pôvodný termín: ${formattedOldDate}</del></p>
                     <p style="margin: 5px 0;"><strong>Nový termín: ${formattedNewDate}</strong></p>
                     <p style="margin: 5px 0;"><strong>Klient:</strong> ${esc(clientName)}</p>
                </div>
            `;
            await sendEmail({ to: oldEmpEmail, subject: empSubject, html: getEmailTemplate(empSubject, empBody) });
            
            // If they changed the employee, notify the new employee as well!
            if (data.employee_id !== existingApp.employee_id) {
                const { data: newEmp } = await supabase.from('employees').select('email, name').eq('id', data.employee_id).single();
                if (newEmp?.email) {
                    await sendEmail({ to: newEmp.email, subject: empSubject, html: getEmailTemplate(empSubject, empBody) });
                }
            }
        }
    } catch (e) {
        console.error('Failed to send reschedule emails:', e);
    }

    revalidatePath('/dashboard/cosmetics/appointments');
    revalidatePath('/admin/cosmetics/reservations');
    revalidatePath('/dashboard');
    return { success: true };
}

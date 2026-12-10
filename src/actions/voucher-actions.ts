'use server';

import { createClient } from '@/utils/supabase/server';
import { revalidatePath } from 'next/cache';
import { headers } from 'next/headers';


function generateVoucherCode(length: number = 8): string {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // No I, 1, O, 0 for clarity
    let result = '';
    for (let i = 0; i < length; i++) {
        result += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return result;
}

import { createVoucherCheckoutSession } from '@/app/actions/stripe';

// A training voucher is only worth the number in "Počet vstupov" — the description is
// just text. With 0 the buyer pays and the recipient gets nothing, so 0 is refused
// both when the product is saved and when it is sold.
function readVoucherProductFields(formData: FormData) {
    const title = ((formData.get('title') as string) || '').trim();
    const price = parseFloat(formData.get('price') as string);
    const category = (formData.get('category') as string) || 'Training';
    const description = (formData.get('description') as string) || '';
    const rawCredits = parseInt(formData.get('credits') as string, 10);
    // Beauty vouchers are redeemed at the reception and never add entries.
    const credits = category === 'Beauty' ? 0 : rawCredits;

    if (!title) return { error: 'Zadajte názov produktu.' };
    if (!Number.isFinite(price) || price <= 0) return { error: 'Zadajte cenu vyššiu ako 0 €.' };
    if (category !== 'Beauty' && (!Number.isInteger(credits) || credits < 1)) {
        return { error: 'Poukaz na tréningy musí mať aspoň 1 vstup. Vstupy uvedené len v popise sa klientovi nepripíšu.' };
    }
    return { title, price, category, description, credits };
}

export async function buyVoucher(formData: FormData) {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();

    // Check user auth UNLESS isGuest is true
    const isGuest = formData.get('isGuest') === 'true';
    if (!user && !isGuest) {
        return { success: false, message: 'Musíte byť prihlásený.' };
    }

    const productId = formData.get('productId') as string;
    const recipientEmail = formData.get('recipientEmail') as string;
    const senderName = formData.get('senderName') as string;
    const message = formData.get('message') as string;

    // Billing Data (Optional, but usually present)
    const billingData = {
        billing_name: formData.get('billing_name') as string,
        billing_street: formData.get('billing_street') as string,
        billing_city: formData.get('billing_city') as string,
        billing_zip: formData.get('billing_zip') as string,
        billing_country: formData.get('billing_country') as string,
        customer_email: formData.get('customer_email') as string, // Crucial for guests
        full_name: formData.get('full_name') as string,
        company_name: formData.get('company_name') as string,
        company_ico: formData.get('company_ico') as string,
        company_dic: formData.get('company_dic') as string,
        company_ic_dph: formData.get('company_ic_dph') as string
    };

    // 1. Fetch Product
    const { data: product, error: productError } = await supabase
        .from('voucher_products')
        .select('*')
        .eq('id', productId)
        .single();

    if (productError || !product) {
        return { success: false, message: 'Produkt sa nenašiel.' };
    }

    if (!product.is_active) {
        return { success: false, message: 'Tento poukaz už nie je v ponuke.' };
    }

    // Never take money for a training voucher that would add no entries.
    if (product.category !== 'Beauty' && !(Number(product.credit_amount) >= 1)) {
        console.error('Voucher product has no entries set, purchase refused:', product.id);
        return { success: false, message: 'Tento poukaz sa momentálne nedá zakúpiť. Kontaktujte nás prosím.' };
    }

    // 2. Create Stripe Checkout Session
    const origin = (await headers()).get('origin') || process.env.NEXT_PUBLIC_BASE_URL || 'http://localhost:3001';

    // Determine Redirect URLs
    let redirectUrls;
    if (isGuest) {
        redirectUrls = {
            success: `${origin}/vouchers/embed?success=true`,
            cancel: `${origin}/vouchers/embed?canceled=true`
        };
    }

    const sessionRes = await createVoucherCheckoutSession(
        product.id,
        product.price,
        product.credit_amount,
        recipientEmail,
        senderName,
        message,
        billingData, // NEW: Pass billing data
        redirectUrls, // NEW: Pass redirect URLs
        product.category, // NEW: Pass Category for VAT
        product.title
    );

    if (sessionRes?.error) {
        return { success: false, message: sessionRes.error };
    }

    if (sessionRes?.url) {
        return { success: true, url: sessionRes.url };
    }

    return { success: false, message: 'Nepodarilo sa vytvoriť platbu.' };
}

export async function createVoucherProduct(formData: FormData) {
    const supabase = await createClient();

    // Check admin role
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return { success: false, message: 'Unauthorized' };

    const { data: profile } = await supabase.from('profiles').select('role').eq('id', user.id).single();
    if (profile?.role !== 'admin') return { success: false, message: 'Unauthorized' };

    const fields = readVoucherProductFields(formData);
    if ('error' in fields) return { success: false, message: fields.error };
    const { title, price, credits, category, description } = fields;

    const { error } = await supabase.from('voucher_products').insert({
        title,
        price,
        credit_amount: credits,
        category,
        description,
        is_active: true
    });

    if (error) {
        console.error('Create product error:', error);
        return { success: false, message: `Chyba DB: ${error.message} (${error.code})` };
    }

    revalidatePath('/admin/vouchers');
    revalidatePath('/shop/voucher');
    return { success: true, message: 'Produkt vytvorený.' };
}

export async function checkVoucher(code: string) {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();

    // Basic Auth Check
    if (!user) return { success: false, message: 'Unauthorized' };

    // Check role
    const { data: profile } = await supabase.from('profiles').select('role').eq('id', user.id).single();
    if (!['admin', 'employee'].includes(profile?.role)) {
        return { success: false, message: 'Unauthorized access' };
    }

    const { data: voucher, error: codeError } = await supabase
        .from('vouchers') // Correct table name
        .select(`
            *,
            voucher_products (
                title,
                category,
                price
            )
        `)
        .eq('code', code)
        .single();

    if (codeError || !voucher) {
        return { success: false, message: 'Voucher s týmto kódom neexistuje.' };
    }

    // Map status from DB to frontend boolean
    const isRedeemed = voucher.status === 'redeemed';

    // Return safe details
    return {
        success: true,
        data: {
            code: voucher.code,
            is_redeemed: isRedeemed,
            redeemed_at: voucher.updated_at,
            product: voucher.voucher_products,
            created_at: voucher.created_at
        }
    };
}

export async function redeemBeautyVoucher(code: string) {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();

    if (!user) return { success: false, message: 'Unauthorized' };

    // Check role
    const { data: profile } = await supabase.from('profiles').select('role').eq('id', user.id).single();
    if (!['admin', 'employee'].includes(profile?.role)) {
        return { success: false, message: 'Unauthorized access' };
    }

    // 1. Check current status
    const { data: voucher, error: codeError } = await supabase
        .from('vouchers')
        .select('*')
        .eq('code', code)
        .single();

    if (codeError || !voucher) {
        return { success: false, message: 'Voucher neexistuje.' };
    }

    if (voucher.status === 'redeemed') {
        return { success: false, message: 'Voucher už bol použitý.' };
    }

    // 2. Mark as redeemed
    const { error: updateError } = await supabase
        .from('vouchers')
        .update({
            status: 'redeemed'
        })
        .eq('id', voucher.id);

    if (updateError) {
        return { success: false, message: 'Chyba pri aktualizácii statusu.' };
    }

    return { success: true, message: 'Voucher bol úspešne uplatnený.' };
}

export async function deleteVoucherProduct(id: string) {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();

    if (!user) return { success: false, message: 'Unauthorized' };

    const { data: profile } = await supabase.from('profiles').select('role').eq('id', user.id).single();
    if (profile?.role !== 'admin') return { success: false, message: 'Unauthorized' };

    const { error } = await supabase.from('voucher_products').delete().eq('id', id);

    if (error) {
        return { success: false, message: `Chyba pri mazaní: ${error.message}` };
    }

    revalidatePath('/admin/vouchers');
    revalidatePath('/shop/voucher');
    return { success: true, message: 'Produkt zmazaný.' };
}

export async function updateVoucherProduct(formData: FormData) {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();

    if (!user) return { success: false, message: 'Unauthorized' };

    const { data: profile } = await supabase.from('profiles').select('role').eq('id', user.id).single();
    if (profile?.role !== 'admin') return { success: false, message: 'Unauthorized' };

    const id = formData.get('id') as string;
    const isActive = formData.get('is_active') === 'on';
    const fields = readVoucherProductFields(formData);
    if ('error' in fields) return { success: false, message: fields.error };
    const { title, price, credits, category, description } = fields;

    const { error } = await supabase.from('voucher_products').update({
        title,
        price,
        credit_amount: credits,
        category,
        description,
        is_active: isActive
    }).eq('id', id);

    if (error) {
        return { success: false, message: `Chyba pri aktualizácii: ${error.message}` };
    }

    revalidatePath('/admin/vouchers');
    revalidatePath('/shop/voucher');
    return { success: true, message: 'Produkt aktualizovaný.' };
}

export async function verifyDashboardCode(code: string) {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();

    if (!user) return { success: false, message: 'Unauthorized' };

    const { data: profile } = await supabase.from('profiles').select('role').eq('id', user.id).single();
    if (!['admin', 'employee'].includes(profile?.role)) {
        return { success: false, message: 'Unauthorized access' };
    }

    const cleanCode = code.trim().toUpperCase();

    // 1. Check if it's a gift voucher
    const { data: voucher } = await supabase
        .from('vouchers')
        .select(`
            *,
            voucher_products (
                title,
                category,
                price
            )
        `)
        .eq('code', cleanCode)
        .single();

    if (voucher) {
        return {
            success: true,
            data: {
                type: 'voucher',
                code: voucher.code,
                is_redeemed: voucher.status === 'redeemed',
                redeemed_at: voucher.updated_at,
                product: voucher.voucher_products,
                created_at: voucher.created_at
            }
        };
    }

    // 2. Check if it's a discount coupon
    const { data: coupon } = await supabase
        .from('discount_coupons')
        .select('*')
        .eq('code', cleanCode)
        .single();

    if (coupon) {
        // Calculate if it's valid based on dates
        const now = new Date();
        const validFromDate = coupon.valid_from ? new Date(coupon.valid_from) : null;
        const validUntilDate = coupon.valid_until ? new Date(coupon.valid_until) : null;

        let isValidByDate = true;
        if (validFromDate && now < validFromDate) isValidByDate = false;
        if (validUntilDate && now > validUntilDate) isValidByDate = false;

        const isFullyValid = coupon.active && !coupon.used && isValidByDate;

        return {
            success: true,
            data: {
                type: 'coupon',
                id: coupon.id,
                code: coupon.code,
                discount_type: coupon.discount_type,
                discount_value: coupon.discount_value,
                active: coupon.active,
                used: coupon.used,
                valid_from: coupon.valid_from,
                valid_until: coupon.valid_until,
                target_user_id: coupon.target_user_id,
                usage_limit: coupon.usage_limit,
                is_valid: isFullyValid,
                created_at: coupon.created_at
            }
        };
    }

    return { success: false, message: 'Kód alebo voucher sa nenašiel.' };
}

export async function invalidateDiscountCoupon(code: string) {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();

    if (!user) return { success: false, message: 'Unauthorized' };

    const { data: profile } = await supabase.from('profiles').select('role').eq('id', user.id).single();
    if (!['admin', 'employee'].includes(profile?.role)) {
        return { success: false, message: 'Unauthorized access' };
    }

    const cleanCode = code.trim().toUpperCase();

    const { error: updateError } = await supabase
        .from('discount_coupons')
        .update({ active: false })
        .eq('code', cleanCode);

    if (updateError) {
        return { success: false, message: 'Nepodarilo sa zmeniť stav kupónu.' };
    }

    // Revalidate relevant pages if needed
    // revalidatePath('/dashboard');
    return { success: true, message: 'Kupón bol úspešne zneaktívnený.' };
}

